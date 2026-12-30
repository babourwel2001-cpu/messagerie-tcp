// Client texte de la messagerie, en ligne de commande.
//
// Rôle de ce fichier : se connecter au serveur, négocier le canal
// protégé ECDH et HKDF, puis échanger des messages chiffrés et
// authentifiés. Les commandes tapées sont traduites par
// commands.js, les réponses du serveur sont affichées en couleur.
//
// Les commandes métier restent bloquées tant que le canal chiffré
// et authentifié n'est pas disponible.
//
// Lancement : npm run client -- --name alice
// Variables : SERVER_HOST et SERVER_PORT, par défaut 127.0.0.1:8080.
//
// Plan du fichier :
//   1. Arguments et configuration.
//   2. État de la connexion et nettoyage.
//   3. Connexion et négociation du canal.
//   4. Réception et affichage des messages serveur.
//   5. Saisie des commandes.

const net = require("node:net");
const readline = require("node:readline");

const kleur = require("kleur");
const yargs = require("yargs/yargs");
const { hideBin } = require("yargs/helpers");

const { buildClientKey, buildClientQuit } = require("../common/messages");
const { parseCommand } = require("./commands");
const {
  createKeyExchange,
  deriverClesSession,
  creerEnveloppe,
  ouvrirEnveloppe,
  encoderEnveloppe,
  extraireEnveloppes,
} = require("../common/crypto");
const { validateServerKey } = require("../common/negociation");

// ------------------------------------------------------------------
// 1. Arguments et configuration
// ------------------------------------------------------------------

const argv = yargs(hideBin(process.argv))
  .option("name", {
    type: "string",
    demandOption: true,
    describe: "Nom de l'utilisateur",
  })
  .strict()
  .parse();

const name = argv.name.trim();

if (name === "") {
  console.error("Le nom ne peut pas être vide.");
  process.exit(1);
}

const HOST = process.env.SERVER_HOST || "127.0.0.1";
const PORT = Number(process.env.SERVER_PORT || "8080");

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("SERVER_PORT doit être un entier entre 1 et 65535.");
  process.exit(1);
}

// ------------------------------------------------------------------
// 2. État de la connexion et nettoyage
// ------------------------------------------------------------------

const client = new net.Socket();

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: ">",
});

// Tampon pour les données TCP reçues en plusieurs morceaux.
let pending = Buffer.alloc(0);

// Négociation ECDH, puis clés de session dérivées par HKDF.
let etatNegociation = "connexion";
let echange = null;
let secretPartage = null;
let clientNonce = null;
let serverNonce = null;
let clesSession = null;

// Séquences indépendantes dans chaque direction, anti-rejeu.
let sequenceClient = null;
let sequenceServeur = null;
let authentifie = false;
let delaiNegociation = null;

// Compteur local, propre à une direction et à une connexion.
// prochaine donne le numéro à émettre, verifier contrôle le
// numéro reçu, exactement le suivant, ni trou ni rejeu.
function creerCompteurSequence() {
  let valeur = 0;

  return {
    prochaine() {
      valeur += 1;
      return valeur;
    },

    verifier(sequence) {
      if (sequence !== valeur + 1) {
        throw new Error(
          `Séquence invalide : attendu ${valeur + 1}, reçu ${sequence}`,
        );
      }

      valeur += 1;
    },
  };
}

// Efface les données sensibles lors d'une erreur ou d'une fermeture.
function nettoyerNegociation() {
  clearTimeout(delaiNegociation);

  if (secretPartage !== null) {
    secretPartage.fill(0);
    secretPartage = null;
  }

  if (clesSession !== null) {
    clesSession.encryptionKey.fill(0);
    clesSession.macKey.fill(0);
    clesSession = null;
  }

  sequenceClient = null;
  sequenceServeur = null;
  echange = null;
  clientNonce = null;
  serverNonce = null;
  pending = Buffer.alloc(0);
  etatNegociation = "ferme";
}

// Chiffre et authentifie un message applicatif avant l'envoi.
function envoyerProtege(message) {
  const enveloppe = creerEnveloppe(
    clesSession,
    name,
    "server",
    sequenceClient.prochaine(),
    JSON.stringify(message),
  );

  client.write(encoderEnveloppe(enveloppe));
}

// ------------------------------------------------------------------
// 3. Connexion et négociation du canal
// ------------------------------------------------------------------
// À la connexion, le client envoie sa clé publique et son nonce,
// en clair, puis attend ceux du serveur. Dix secondes maximum.

client.on("connect", () => {
  console.log(kleur.green("Connexion TCP établie."));

  try {
    echange = createKeyExchange();
    clientNonce = Buffer.from(echange.nonce, "base64");
    etatNegociation = "attente-cle";

    delaiNegociation = setTimeout(() => {
      console.error(kleur.red("Délai de négociation dépassé."));
      client.destroy();
    }, 10000);

    client.write(
      encoderEnveloppe(buildClientKey(echange.publicKey, echange.nonce)),
    );

    console.log("Clé publique envoyée. Attente du serveur...");
  } catch (error) {
    console.error(kleur.red(`Échec de la négociation : ${error.message}`));
    client.destroy();
  }
});

// Termine la négociation avec la réponse du serveur : secret ECDH,
// clés HKDF, secret effacé, canal actif.
function terminerNegociation(enveloppe) {
  const donnees = validateServerKey(enveloppe);

  serverNonce = donnees.nonce;
  secretPartage = echange.computeSecret(
    donnees.publicKey.toString("base64"),
  );
  clesSession = deriverClesSession(secretPartage, clientNonce, serverNonce);

  secretPartage.fill(0);
  secretPartage = null;

  etatNegociation = "canal-actif";
  clearTimeout(delaiNegociation);
  echange = null;

  sequenceClient = creerCompteurSequence();
  sequenceServeur = creerCompteurSequence();

  console.log(
    "Canal protégé établi. Utilisez register;motdepasse ou login;motdepasse.",
  );
}

// ------------------------------------------------------------------
// 4. Réception et affichage des messages serveur
// ------------------------------------------------------------------

// Affiche un message serveur déchiffré, en couleur selon son type.
function afficherMessage(message) {
  switch (message.action) {
    case "server-hello":
    case "server-group-created":
    case "server-group-joined":
    case "server-group-invited":
    case "server-group-unbanned":
      console.log(kleur.green(message.msg));
      break;

    case "server-error":
      console.error(kleur.red(message.msg));
      break;

    case "server-message":
      console.log(kleur.cyan(`[Privé] <${message.sender}> ${message.msg}`));
      break;

    case "server-broadcast":
      console.log(kleur.yellow(`[À tous] <${message.sender}> ${message.msg}`));
      break;

    case "server-clients":
      console.log(
        kleur.blue("Utilisateurs connectés :"),
        message.clients.join(", "),
      );
      break;

    case "server-goodbye":
      console.log(kleur.green(message.msg));
      client.end();
      break;

    case "server-groups":
      console.log(
        kleur.blue("Groupes disponibles :"),
        message.groups.join(", "),
      );
      break;

    case "server-group-left":
    case "server-group-kicked":
      console.log(kleur.yellow(message.msg));
      break;

    case "server-group-banned":
      console.log(kleur.red(message.msg));
      break;

    case "server-members":
      console.log(
        kleur.blue(`Membres de ${message.group} :`),
        message.members.join(", "),
      );
      break;

    case "server-group-message":
      console.log(
        kleur.cyan(`[${message.group}] <${message.sender}> ${message.msg}`),
      );
      break;

    case "server-group-messages":
      console.log(kleur.blue(`Historique de ${message.group} :`));

      for (const item of message.messages) {
        const date = item.date || "date inconnue";
        console.log(kleur.cyan(`[${date}] <${item.sender}> ${item.msg}`));
      }
      break;

    case "server-group-invitation":
      console.log(kleur.magenta(message.msg));
      break;

    case "server-group-states":
      console.log(kleur.blue(`Événements de ${message.group} :`));

      for (const event of message.states) {
        const destination = event.details.dest
          ? ` (${event.details.dest})`
          : "";
        const reason = event.details.reason
          ? ` - ${event.details.reason}`
          : "";

        console.log(
          kleur.yellow(
            `[${event.timestamp}] ${event.actor} -> ${event.type}${destination}${reason}`,
          ),
        );
      }
      break;

    case "auth-result":
      if (message.ok && message.code === "authenticated") {
        authentifie = true;
        console.log(kleur.green("Authentification réussie."));
      } else if (message.ok && message.code === "registered") {
        console.log(
          kleur.green("Compte créé. Connecte-toi avec login;motdepasse."),
        );
      } else if (!message.ok) {
        console.error(
          kleur.red(`Authentification refusée : ${message.code}`),
        );
      }
      break;

    case "server-history":
      console.log(kleur.blue("Historique du compte :"));

      for (const item of message.items) {
        console.log(
          kleur.cyan(
            `[${item.date}] <${item.sender || "inconnu"}> ${item.msg || ""}`,
          ),
        );
      }
      break;

    default:
      console.error(kleur.red(`Action serveur inconnue : ${message.action}`));
  }
}

// Réception, cadrage et traitement. Le tampon accumule les octets,
// extraireEnveloppes rend les messages complets et le fragment
// restant, malgré les fragmentations TCP.
client.on("data", (chunk) => {
  try {
    pending = Buffer.concat([pending, chunk]);

    const resultat = extraireEnveloppes(pending);
    pending = resultat.reste;

    for (const enveloppe of resultat.enveloppes) {
      if (etatNegociation === "attente-cle") {
        try {
          terminerNegociation(enveloppe);
        } catch (error) {
          console.error(
            kleur.red(`Échec de la négociation : ${error.message}`),
          );
          client.destroy();
          return;
        }

        continue;
      }

      if (etatNegociation !== "canal-actif") {
        console.error(kleur.red("Message inattendu."));
        client.destroy();
        return;
      }

      try {
        sequenceServeur.verifier(enveloppe.sequence);

        const message = JSON.parse(ouvrirEnveloppe(clesSession, enveloppe));
        afficherMessage(message);
      } catch (error) {
        console.error(
          kleur.red(`Message protégé invalide : ${error.message}`),
        );
        client.destroy();
        return;
      }

      rl.prompt();
    }
  } catch (error) {
    console.error(kleur.red(`Message ou cadrage invalide : ${error.message}`));
    client.destroy();
  }
});

client.on("error", (error) => {
  console.error(kleur.red(`Connection error: ${error.message}`));
  nettoyerNegociation();
});

client.on("close", () => {
  console.log("Disconnected");
  rl.close();
  nettoyerNegociation();
});

// ------------------------------------------------------------------
// 5. Saisie des commandes
// ------------------------------------------------------------------
// Chaque ligne est traduite par commands.js, puis envoyée dans une
// enveloppe chiffrée et authentifiée.

rl.on("line", (line) => {
  if (line.trim() === "q") {
    envoyerProtege(buildClientQuit(name));
    client.end();
    rl.close();
    return;
  }

  if (etatNegociation !== "canal-actif") {
    console.log("Le canal protégé n'est pas encore disponible.");
    rl.prompt();
    return;
  }

  try {
    const message = parseCommand(line, name);

    if (message !== null) {
      envoyerProtege(message);
    }
  } catch (error) {
    console.log(error.message);
  }

  rl.prompt();
});

rl.on("close", () => {
  if (!client.destroyed) {
    client.end();
  }
});

client.connect(PORT, HOST);
