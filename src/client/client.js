// Client de la messagerie, texte par défaut, plein écran avec --ui.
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
// Plein écran blessed : npm run client -- --name alice --ui
// Variables : SERVER_HOST et SERVER_PORT, par défaut 127.0.0.1:8080.
//
// Plan du fichier :
//   1. Arguments et configuration.
//   2. État de la connexion et nettoyage.
//   3. Connexion et négociation du canal.
//   4. Réception et affichage des messages serveur.
//   5. Saisie des commandes.

const net = require("node:net");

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
const {
  creerInterfaceTexte,
  creerInterfacePleinEcran,
} = require("./interface");

// ------------------------------------------------------------------
// 1. Arguments et configuration
// ------------------------------------------------------------------

const argv = yargs(hideBin(process.argv))
  .option("name", {
    type: "string",
    demandOption: true,
    describe: "Nom de l'utilisateur",
  })
  .option("ui", {
    type: "boolean",
    default: false,
    describe: "Interface plein écran blessed",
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

// Affichage choisi au lancement, même logique réseau dans les
// deux cas, voir interface.js. Le plein écran exige un terminal.
if (argv.ui && (!process.stdin.isTTY || !process.stdout.isTTY)) {
  console.error("L'interface plein écran nécessite un terminal interactif.");
  process.exit(1);
}

let interfaceClient = null;

function afficher(texte, couleur) {
  interfaceClient.afficher(texte, couleur);
}

function afficherErreur(texte) {
  interfaceClient.erreur(texte);
}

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
  afficher("Connexion TCP établie.", "green");

  try {
    echange = createKeyExchange();
    clientNonce = Buffer.from(echange.nonce, "base64");
    etatNegociation = "attente-cle";

    delaiNegociation = setTimeout(() => {
      afficherErreur("Délai de négociation dépassé.");
      client.destroy();
    }, 10000);

    client.write(
      encoderEnveloppe(buildClientKey(echange.publicKey, echange.nonce)),
    );

    afficher("Clé publique envoyée. Attente du serveur...");
  } catch (error) {
    afficherErreur(`Échec de la négociation : ${error.message}`);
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

  interfaceClient.statut("Canal protégé actif");
  afficher(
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
      afficher(message.msg, "green");
      break;

    case "server-error":
      afficherErreur(message.msg);
      break;

    case "server-message":
      afficher(`[Privé] <${message.sender}> ${message.msg}`, "cyan");
      break;

    case "server-broadcast":
      afficher(`[À tous] <${message.sender}> ${message.msg}`, "yellow");
      break;

    case "server-clients":
      afficher(
        `Utilisateurs connectés : ${message.clients.join(", ")}`,
        "blue",
      );
      break;

    case "server-goodbye":
      afficher(message.msg, "green");
      client.end();
      break;

    case "server-groups":
      afficher(
        `Groupes disponibles : ${message.groups.join(", ")}`,
        "blue",
      );
      break;

    case "server-group-left":
    case "server-group-kicked":
      afficher(message.msg, "yellow");
      break;

    case "server-group-banned":
      afficher(message.msg, "red");
      break;

    case "server-members":
      afficher(
        `Membres de ${message.group} : ${message.members.join(", ")}`,
        "blue",
      );
      break;

    case "server-group-message":
      afficher(
        `[${message.group}] <${message.sender}> ${message.msg}`,
        "cyan",
      );
      break;

    case "server-group-messages":
      afficher(`Historique de ${message.group} :`, "blue");

      for (const item of message.messages) {
        const date = item.date || "date inconnue";
        afficher(`[${date}] <${item.sender}> ${item.msg}`, "cyan");
      }
      break;

    case "server-group-invitation":
      afficher(message.msg, "magenta");
      break;

    case "server-group-states":
      afficher(`Événements de ${message.group} :`, "blue");

      for (const event of message.states) {
        const destination = event.details.dest
          ? ` (${event.details.dest})`
          : "";
        const reason = event.details.reason
          ? ` - ${event.details.reason}`
          : "";

        afficher(
          `[${event.timestamp}] ${event.actor} -> ${event.type}${destination}${reason}`,
          "yellow",
        );
      }
      break;

    case "auth-result":
      if (message.ok && message.code === "authenticated") {
        authentifie = true;
        afficher("Authentification réussie.", "green");
      } else if (message.ok && message.code === "registered") {
        afficher(
          "Compte créé. Connecte-toi avec login;motdepasse.",
          "green",
        );
      } else if (!message.ok) {
        afficherErreur(`Authentification refusée : ${message.code}`);
      }
      break;

    case "server-history":
      afficher("Historique du compte :", "blue");

      for (const item of message.items) {
        afficher(
          `[${item.date}] <${item.sender || "inconnu"}> ${item.msg || ""}`,
          "cyan",
        );
      }
      break;

    default:
      afficherErreur(`Action serveur inconnue : ${message.action}`);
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
          afficherErreur(`Échec de la négociation : ${error.message}`);
          client.destroy();
          return;
        }

        continue;
      }

      if (etatNegociation !== "canal-actif") {
        afficherErreur("Message inattendu.");
        client.destroy();
        return;
      }

      try {
        sequenceServeur.verifier(enveloppe.sequence);

        const message = JSON.parse(ouvrirEnveloppe(clesSession, enveloppe));
        afficherMessage(message);
      } catch (error) {
        afficherErreur(`Message protégé invalide : ${error.message}`);
        client.destroy();
        return;
      }

    }
  } catch (error) {
    afficherErreur(`Message ou cadrage invalide : ${error.message}`);
    client.destroy();
  }
});

client.on("error", (error) => {
  afficherErreur(`Connection error: ${error.message}`);
  nettoyerNegociation();
});

client.on("close", () => {
  afficher("Disconnected");
  interfaceClient.statut("Déconnecté");
  interfaceClient.fermer();
  nettoyerNegociation();
});

// ------------------------------------------------------------------
// 5. Saisie des commandes
// ------------------------------------------------------------------
// Chaque ligne est traduite par commands.js, puis envoyée dans une
// enveloppe chiffrée et authentifiée.

function traiterLigne(line) {
  if (line.trim() === "aide") {
    interfaceClient.aide();
    return;
  }

  if (line.trim() === "q") {
    // Avant la négociation, il n'y a pas de canal pour dire au
    // revoir : on ferme simplement la connexion.
    if (etatNegociation === "canal-actif") {
      envoyerProtege(buildClientQuit(name));
    }

    client.end();
    interfaceClient.fermer();
    return;
  }

  if (etatNegociation !== "canal-actif") {
    afficher("Le canal protégé n'est pas encore disponible.");
    return;
  }

  try {
    const message = parseCommand(line, name);

    if (message !== null) {
      envoyerProtege(message);
    }
  } catch (error) {
    afficher(error.message);
  }
}

interfaceClient = argv.ui
  ? creerInterfacePleinEcran({
      name,
      host: HOST,
      port: PORT,
      onLigne: traiterLigne,
      onFermeture: () => {
        if (!client.destroyed) {
          client.end();
        }
      },
    })
  : creerInterfaceTexte({
      onLigne: traiterLigne,
      onFermeture: () => {
        if (!client.destroyed) {
          client.end();
        }
      },
    });

if (argv.ui) {
  afficher("Tape aide pour afficher les commandes.");
}

client.connect(PORT, HOST);
