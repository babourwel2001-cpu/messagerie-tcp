// Intégration du serveur TLS : vrai serveur, vrais clients TLS.
//
// Un certificat auto-signé temporaire est généré pour le test,
// le client le vérifie comme le vrai client-tls.js. Aucune
// dépendance à certs/, ignoré par Git : le clone propre passe.
// La base est en mémoire, neuve pour ce fichier.

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const { once } = require("node:events");

const { createServer } = require("../../src/server/server-tls");
const database = require("../../src/server/database");
const { parseCommand } = require("../../src/client/commands");

// Certificat de test généré à la volée dans un dossier temporaire.
function genererCertificatTest() {
  const dossier = fs.mkdtempSync(path.join(os.tmpdir(), "messagerie-tls-"));
  const keyPath = path.join(dossier, "key.pem");
  const certPath = path.join(dossier, "cert.pem");

  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", keyPath,
    "-out", certPath,
    "-days", "1",
    "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { stdio: "ignore" });

  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
}

const { key: KEY, cert: CERT } = genererCertificatTest();

// Petit client TLS de test : envoie des objets, attend des actions
// précises, jamais « un peu de temps ».
class ClientTlsTest {
  constructor(socket, nom) {
    this.socket = socket;
    this.nom = nom;
    this.recus = [];
    this.attentes = [];
    this.buffer = "";

    socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");

      let index;
      while ((index = this.buffer.indexOf("\n")) !== -1) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);

        if (line === "") continue;

        const message = JSON.parse(line);

        const attente = this.attentes.findIndex(
          ({ action }) => message.action === action,
        );

        if (attente !== -1) {
          const [{ resolve }] = this.attentes.splice(attente, 1);
          resolve(message);
        } else {
          this.recus.push(message);
        }
      }
    });
  }

  static async connecter(port, nom) {
    const socket = tls.connect({
      host: "127.0.0.1",
      port,
      ca: CERT,
      servername: "localhost",
      rejectUnauthorized: true,
    });

    await once(socket, "secureConnect");
    return new ClientTlsTest(socket, nom);
  }

  envoyer(message) {
    this.socket.write(JSON.stringify(message) + "\n");
  }

  commande(ligne) {
    this.envoyer(parseCommand(ligne, this.nom));
  }

  attendre(action, delai = 5000) {
    const deja = this.recus.find((m) => m.action === action);
    if (deja) {
      this.recus.splice(this.recus.indexOf(deja), 1);
      return Promise.resolve(deja);
    }

    return new Promise((resolve, reject) => {
      const minuteur = setTimeout(() => {
        reject(
          new Error(
            `${this.nom} : ${action} non reçu en ${delai} ms. Reçus : ${JSON.stringify(this.recus)}`,
          ),
        );
      }, delai);

      this.attentes.push({
        action,
        resolve: (message) => {
          clearTimeout(minuteur);
          resolve(message);
        },
      });
    });
  }

  async inscrireEtConnecter(motDePasse = "motdepasse-test") {
    this.commande(`register;${motDePasse}`);
    const inscription = await this.attendre("auth-result");
    assert.equal(inscription.ok, true, inscription.code);

    this.commande(`login;${motDePasse}`);
    const connexion = await this.attendre("auth-result");
    assert.equal(connexion.ok, true, connexion.code);
    assert.equal(connexion.code, "authenticated");
  }

  async fermer() {
    if (!this.socket.destroyed) {
      this.socket.end();
      await once(this.socket, "close").catch(() => {});
    }
  }
}

describe("Serveur TLS", function () {
  this.timeout(15000);

  let server;
  let port;
  const clients = [];

  before(async function () {
    await database.open(":memory:");
    server = createServer({ key: KEY, cert: CERT });

    const ecoute = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ecoute;
    port = server.address().port;
  });

  after(async function () {
    for (const client of clients) {
      await client.fermer();
    }

    await new Promise((resolve) => server.close(resolve));
    await database.close();
  });

  async function nouveauClient(nom) {
    const client = await ClientTlsTest.connecter(port, nom);
    clients.push(client);
    return client;
  }

  it("refuse les commandes avant authentification", async function () {
    const anonyme = await nouveauClient("anonyme-tls");

    anonyme.commande("ls");
    const reponse = await anonyme.attendre("server-error");
    assert.equal(reponse.msg, "Authentification requise.");
  });

  it("inscrit, connecte, diffuse et liste les connectés", async function () {
    const alice = await nouveauClient("alice-tls");
    const david = await nouveauClient("david-tls");

    await alice.inscrireEtConnecter();
    await david.inscrireEtConnecter();

    alice.commande("b;salut en TLS");
    const diffusion = await david.attendre("server-broadcast");
    assert.equal(diffusion.sender, "alice-tls");
    assert.equal(diffusion.msg, "salut en TLS");

    alice.commande("s;david-tls;message privé");
    const prive = await david.attendre("server-message");
    assert.equal(prive.msg, "message privé");

    alice.commande("ls");
    const liste = await alice.attendre("server-clients");
    assert.ok(liste.clients.includes("alice-tls"));
    assert.ok(liste.clients.includes("david-tls"));
  });

  it("refuse un mauvais mot de passe et un nom déjà pris", async function () {
    const intrus = await nouveauClient("alice-tls");

    intrus.commande("register;autre-motdepasse");
    const inscription = await intrus.attendre("auth-result");
    assert.equal(inscription.ok, false);
    assert.equal(inscription.code, "name-taken");

    intrus.commande("login;mauvais-motdepasse");
    const connexion = await intrus.attendre("auth-result");
    assert.equal(connexion.ok, false);
    assert.equal(connexion.code, "bad-credentials");
  });

  it("crée un groupe, invite et échange un message de groupe", async function () {
    const modo = await nouveauClient("modo-tls");
    const membre = await nouveauClient("membre-tls");

    await modo.inscrireEtConnecter();
    await membre.inscrireEtConnecter();

    modo.commande("cg;groupe-tls");
    await modo.attendre("server-group-created");

    modo.commande("invite;groupe-tls;membre-tls");
    await modo.attendre("server-group-invited");
    const invitation = await membre.attendre("server-group-invitation");
    assert.equal(invitation.group, "groupe-tls");

    membre.commande("j;groupe-tls");
    await membre.attendre("server-group-joined");

    modo.commande("bg;groupe-tls;bienvenue");
    const message = await membre.attendre("server-group-message");
    assert.equal(message.msg, "bienvenue");

    membre.commande("messages;groupe-tls");
    const historique = await membre.attendre("server-group-messages");
    assert.equal(historique.messages.length, 1);
    assert.equal(historique.messages[0].msg, "bienvenue");
  });

  it("garde l'historique du compte et dit au revoir", async function () {
    const solo = await nouveauClient("solo-tls");
    await solo.inscrireEtConnecter();

    solo.commande("b;à garder");
    await solo.attendre("server-broadcast");

    // L'écriture de l'historique est asynchrone : on sonde.
    let items = [];
    for (let essai = 0; essai < 20 && items.length === 0; essai += 1) {
      solo.commande("history");
      const reponse = await solo.attendre("server-history");
      items = reponse.items;

      if (items.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    assert.ok(items.some((item) => item.msg === "à garder"));

    solo.commande("q");
    const auRevoir = await solo.attendre("server-goodbye");
    assert.equal(auRevoir.msg, "Au revoir solo-tls");
  });
});
