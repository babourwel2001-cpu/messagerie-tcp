// Client de test : se connecte au port attribué, négocie le canal protégé avec le vrai
// protocole (ECDH, HKDF, enveloppes avec HMAC et séquence), envoie des requêtes et attend
// des réponses PRÉCISES, jamais « un peu de temps ».
//
// Règles :
//  - chaque attente a une durée maximale et un message d'erreur qui dit ce qui était attendu
//    et ce qui est arrivé à la place ;
//  - aucune connexion ni minuterie ne reste ouverte : fermer() / verifierRienOuvert().
const net = require("node:net");

const {
  createKeyExchange,
  deriverClesSession,
  creerEnveloppe,
  ouvrirEnveloppe,
  encoderEnveloppe,
  extraireEnveloppes,
} = require("../../src/common/crypto");
const { validateServerKey } = require("../../src/common/negociation");
const { buildClientKey } = require("../../src/common/messages");

const DELAI_PAR_DEFAUT_MS = 3000;

// Ressources que les tests ont ouvertes et pas encore rendues.
const connexionsOuvertes = new Set();
const minuteriesActives = new Set();

// Minuterie suivie : on sait toujours s'il en reste une.
function minuterie(ms, action) {
  const id = setTimeout(() => {
    minuteriesActives.delete(id);
    action();
  }, ms);

  minuteriesActives.add(id);

  return () => {
    clearTimeout(id);
    minuteriesActives.delete(id);
  };
}

// Pause volontaire et BORNÉE : à réserver à l'observation d'une absence (voir observer()).
function pause(ms) {
  return new Promise((resolve) => minuterie(ms, resolve));
}

function resume(message) {
  return message === undefined ? "?" : JSON.stringify(message).slice(0, 160);
}

class ClientTest {
  constructor(nom, socket) {
    this.nom = nom;
    this.socket = socket;
    this.cles = null; // clés de session, après negocier()
    this.sequenceEnvoi = 0;
    this.sequenceReception = 0;
    this.tampon = Buffer.alloc(0);
    this.recus = []; // messages applicatifs reçus et pas encore consommés
    this.enveloppesBrutes = []; // enveloppes reçues avant la négociation
    this.erreur = null;
    this.ferme = false;
    this.reveil = null;
    this.fermeture = new Promise((resolve) => this.socket.once("close", resolve));

    socket.on("data", (donnees) => this.#recevoir(donnees));
    socket.on("error", (erreur) => {
      this.erreur = erreur;
      this.#reveiller();
    });
    socket.once("close", () => {
      this.ferme = true;
      connexionsOuvertes.delete(this);
      this.#reveiller();
    });
  }

  // Connexion TCP au port attribué.
  static connecter({ port, host = "127.0.0.1", nom, delai = DELAI_PAR_DEFAUT_MS }) {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ port, host });
      const client = new ClientTest(nom, socket);
      connexionsOuvertes.add(client);

      const annuler = minuterie(delai, () => {
        socket.destroy();
        reject(new Error(`${nom} : connexion à ${host}:${port} impossible en ${delai} ms.`));
      });

      socket.once("connect", () => {
        annuler();
        resolve(client);
      });

      socket.once("error", (erreur) => {
        annuler();
        reject(new Error(`${nom} : connexion à ${host}:${port} refusée (${erreur.message}).`));
      });
    });
  }

  #reveiller() {
    if (this.reveil) {
      const reveil = this.reveil;
      this.reveil = null;
      reveil();
    }
  }

  // Réception : on découpe avec le décodeur du projet, puis on ouvre chaque enveloppe.
  #recevoir(donnees) {
    try {
      this.tampon = Buffer.concat([this.tampon, donnees]);

      const { enveloppes, reste } = extraireEnveloppes(this.tampon);
      this.tampon = reste;

      for (const enveloppe of enveloppes) {
        if (this.cles === null) {
          this.enveloppesBrutes.push(enveloppe);
          continue;
        }

        this.sequenceReception += 1;

        if (enveloppe.sequence !== this.sequenceReception) {
          throw new Error(
            `séquence ${enveloppe.sequence} reçue, ${this.sequenceReception} attendue`,
          );
        }

        this.recus.push(JSON.parse(ouvrirEnveloppe(this.cles, enveloppe)));
      }
    } catch (erreur) {
      this.erreur = new Error(`réponse illisible : ${erreur.message}`);
      this.socket.destroy();
    }

    this.#reveiller();
  }

  // Attend jusqu'à ce que `trouver()` renvoie une valeur, ou que le délai soit écoulé.
  async #attendre(description, delai, trouver) {
    const fin = Date.now() + delai;

    for (;;) {
      const valeur = trouver();

      if (valeur !== undefined) {
        return valeur;
      }

      if (this.erreur) {
        throw new Error(`${this.nom} : ${description} — erreur de connexion : ${this.erreur.message}`);
      }

      const reste = fin - Date.now();

      if (reste <= 0 || this.ferme) {
        const etat = this.ferme ? "connexion fermée" : `aucune réponse en ${delai} ms`;
        const vus = this.recus.map(resume).join(" | ") || "rien";

        throw new Error(`${this.nom} : ${description} — ${etat}. Messages reçus entre-temps : ${vus}`);
      }

      await new Promise((resolve) => {
        const annuler = minuterie(reste, resolve);

        this.reveil = () => {
          annuler();
          resolve();
        };
      });
    }
  }

  // Échange de clés : même protocole que le vrai client.
  async negocier({ delai = DELAI_PAR_DEFAUT_MS } = {}) {
    const echange = createKeyExchange();
    const nonceClient = Buffer.from(echange.nonce, "base64");

    this.socket.write(encoderEnveloppe(buildClientKey(echange.publicKey, echange.nonce)));

    const reponse = await this.#attendre("réponse server-key", delai, () => this.enveloppesBrutes.shift());
    const { publicKey, nonce } = validateServerKey(reponse);

    const secret = echange.computeSecret(publicKey.toString("base64"));
    this.cles = deriverClesSession(secret, nonceClient, nonce);
    secret.fill(0);

    return this;
  }

  // Négociation, inscription puis authentification : le client est prêt à utiliser la messagerie.
  async ouvrirSession(motDePasse = `motdepasse-${this.nom}`) {
    await this.negocier();

    const inscription = await this.demander(
      { action: "register", name: this.nom, password: motDePasse },
      "auth-result",
    );

    if (!inscription.ok) {
      throw new Error(`${this.nom} : inscription refusée (${inscription.code}).`);
    }

    const connexion = await this.demander(
      { action: "auth", name: this.nom, password: motDePasse },
      "auth-result",
    );

    if (!connexion.ok) {
      throw new Error(`${this.nom} : authentification refusée (${connexion.code}).`);
    }

    return this;
  }

  // Envoie un message applicatif chiffré, authentifié et numéroté.
  envoyer(message) {
    if (this.cles === null) {
      throw new Error(`${this.nom} : envoyer() avant negocier().`);
    }

    this.sequenceEnvoi += 1;

    const enveloppe = creerEnveloppe(
      this.cles,
      this.nom,
      "server",
      this.sequenceEnvoi,
      JSON.stringify(message),
    );

    this.socket.write(encoderEnveloppe(enveloppe));
  }

  // Fabrique l'enveloppe d'un message (chiffrée, authentifiée, numérotée) SANS l'envoyer.
  // Sert aux tests qui altèrent ou rejouent une enveloppe.
  preparer(message) {
    this.sequenceEnvoi += 1;

    return creerEnveloppe(
      this.cles,
      this.nom,
      "server",
      this.sequenceEnvoi,
      JSON.stringify(message),
    );
  }

  // Écrit une enveloppe telle quelle sur la socket.
  ecrireEnveloppe(enveloppe) {
    this.socket.write(encoderEnveloppe(enveloppe));
  }

  // Attend le PROCHAIN message qui vérifie `critere` : une action (texte) ou une fonction.
  // Les messages qui ne correspondent pas restent disponibles pour les attentes suivantes.
  attendre(critere, { delai = DELAI_PAR_DEFAUT_MS } = {}) {
    const test = typeof critere === "string" ? (m) => m.action === critere : critere;
    const description = `attente de ${typeof critere === "string" ? `« ${critere} »` : "un message précis"}`;

    return this.#attendre(description, delai, () => {
      const index = this.recus.findIndex(test);

      return index === -1 ? undefined : this.recus.splice(index, 1)[0];
    });
  }

  // Envoie une requête, puis attend la réponse attendue.
  async demander(message, critere, options) {
    this.envoyer(message);

    return this.attendre(critere, options);
  }

  // Observation d'une ABSENCE, sur une durée bornée, APRÈS la fin de l'action attendue.
  // Elle ne prouve rien pour toujours : elle complète les tests unitaires sur les destinataires.
  async observer(duree, critere = () => true) {
    await pause(duree);

    return this.recus.filter(critere);
  }

  // Attend que le serveur ferme la connexion de son côté.
  async attendreFermeture({ delai = DELAI_PAR_DEFAUT_MS } = {}) {
    await this.#attendre("attente de la fermeture par le serveur", delai, () => (this.ferme ? true : undefined));
  }

  // Fin de connexion propre : on termine l'écriture, puis on attend la fermeture complète.
  async fermer({ delai = DELAI_PAR_DEFAUT_MS } = {}) {
    if (this.ferme) {
      return;
    }

    this.socket.end();

    const abandon = new Promise((resolve) => {
      const annuler = minuterie(delai, () => {
        this.socket.destroy();
        resolve("abandon");
      });

      this.fermeture.then(() => {
        annuler();
        resolve("ferme");
      });
    });

    if ((await abandon) === "abandon") {
      await this.fermeture;
      throw new Error(`${this.nom} : le serveur n'a pas fermé la connexion en ${delai} ms (fermeture forcée).`);
    }
  }

  // Coupure brutale (sans fin de connexion polie).
  couper() {
    this.socket.destroy();

    return this.fermeture;
  }
}

// À appeler dans after() : échoue si un test a laissé une connexion ou une minuterie.
function verifierRienOuvert() {
  const connexions = [...connexionsOuvertes].map((c) => c.nom);
  const nombreMinuteries = minuteriesActives.size;

  for (const client of connexionsOuvertes) {
    client.socket.destroy();
  }

  connexionsOuvertes.clear();

  if (connexions.length > 0 || minuteriesActives.size > 0) {
    for (const id of minuteriesActives) {
      clearTimeout(id);
    }

    minuteriesActives.clear();

    throw new Error(
      `Ressources laissées ouvertes : connexions [${connexions.join(", ")}], minuteries : ${nombreMinuteries}.`,
    );
  }
}

module.exports = { ClientTest, pause, verifierRienOuvert, DELAI_PAR_DEFAUT_MS };
