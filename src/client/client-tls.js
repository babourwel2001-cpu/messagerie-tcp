// Client TLS de la messagerie, variante de client.js.
//
// Rôle de ce fichier : même messagerie, mais la protection vient
// de TLS plutôt que du canal ECDH maison. TLS assure le
// chiffrement, l'intégrité et l'authentification du serveur,
// dont le client vérifie le certificat avant tout échange.
//
// Les commandes tapées sont traduites par commands.js, comme dans
// client.js, puis envoyées en JSON terminé par un retour à la
// ligne, à l'intérieur du tunnel TLS.
//
// Lancement : npm run client:tls -- --name alice
// Variables : SERVER_HOST et SERVER_PORT, par défaut 127.0.0.1:8443.
// Le certificat attendu est lu dans certs/server-cert.pem.
//
// Plan du fichier :
//   1. Arguments et connexion TLS.
//   2. Réception et affichage des messages serveur.
//   3. Saisie des commandes.

const tls = require("node:tls");
const fs = require("node:fs");
const readline = require("node:readline");

const kleur = require("kleur");
const yargs = require("yargs/yargs");
const { hideBin } = require("yargs/helpers");

const { buildClientQuit } = require("../common/messages");
const { parseCommand } = require("./commands");

// ------------------------------------------------------------------
// 1. Arguments et connexion TLS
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
const PORT = Number(process.env.SERVER_PORT || "8443");

// Le client vérifie le certificat du serveur : rejectUnauthorized
// refuse tout certificat qui ne correspond pas à celui attendu.
const client = tls.connect(
  {
    host: HOST,
    port: PORT,
    ca: fs.readFileSync("certs/server-cert.pem"),
    servername: "localhost",
    rejectUnauthorized: true,
  },
  () => {
    console.log(kleur.green("Connexion TLS établie."));
    console.log("Utilisez register;motdepasse ou login;motdepasse.");
  },
);

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: ">",
});

// Envoi d'un message JSON terminé par un retour à la ligne.
function send(message) {
  client.write(JSON.stringify(message) + "\n");
}

// ------------------------------------------------------------------
// 2. Réception et affichage des messages serveur
// ------------------------------------------------------------------

// Affiche un message serveur, en couleur selon son type.
function afficherMessage(message) {
  switch (message.action) {
    case "auth-result":
      if (message.ok && message.code === "authenticated") {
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
        console.log(
          kleur.cyan(
            `[${item.date || "date inconnue"}] <${item.sender}> ${item.msg}`,
          ),
        );
      }
      break;

    case "server-group-invitation":
      console.log(kleur.magenta(message.msg));
      break;

    case "server-group-states":
      console.log(kleur.blue(`Événements de ${message.group} :`));

      for (const event of message.states) {
        console.log(kleur.yellow(JSON.stringify(event)));
      }
      break;

    default:
      console.error(kleur.red(`Action serveur inconnue : ${message.action}`));
  }
}

// Réception avec cadrage : le tampon garde le fragment incomplet
// entre deux morceaux TCP, seules les lignes complètes sont lues.
let pending = "";

client.on("data", (chunk) => {
  pending += chunk.toString("utf8");

  const lines = pending.split("\n");
  pending = lines.pop();

  for (const line of lines) {
    if (line.trim() === "") {
      continue;
    }

    try {
      afficherMessage(JSON.parse(line));
    } catch (error) {
      console.error(kleur.red(`Message TLS invalide : ${error.message}`));
    }
  }
});

client.on("error", (error) => {
  console.error(kleur.red(`Erreur TLS : ${error.message}`));
});

client.on("close", () => {
  console.log("Disconnected");
  rl.close();
});

// ------------------------------------------------------------------
// 3. Saisie des commandes
// ------------------------------------------------------------------
// Même traduction que client.js, via commands.js : une seule
// définition des commandes pour les deux clients.

rl.on("line", (line) => {
  if (line.trim() === "q") {
    send(buildClientQuit(name));
    client.end();
    rl.close();
    return;
  }

  try {
    const message = parseCommand(line, name);

    if (message !== null) {
      send(message);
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
