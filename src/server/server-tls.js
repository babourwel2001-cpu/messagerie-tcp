// Serveur TLS de la messagerie, variante de server.js.
//
// Rôle de ce fichier : la même messagerie, comptes, groupes et
// historique SQLite, mais la protection vient de TLS plutôt que
// du canal ECDH maison. TLS assure le chiffrement, l'intégrité
// et l'authentification du serveur par certificat.
//
// Les messages sont du JSON terminé par un retour à la ligne,
// à l'intérieur du tunnel TLS. Rien ne passe avant
// l'authentification, sauf register et auth.
//
// Lancement : npm run server:tls, certificat et clé dans certs/.
// Variables : SERVER_HOST et SERVER_PORT, par défaut 127.0.0.1:8443.
//
// Plan du fichier :
//   1. Configuration et envoi.
//   2. Création du serveur et sessions.
//   3. Authentification.
//   4. Commandes métier.
//   5. Fermeture et démarrage.

const tls = require("node:tls");
const fs = require("node:fs");

const { ACTIONS } = require("../common/protocol");
const {
  buildServerMessage,
  buildServerError,
  buildServerBroadcast,
  buildServerClients,
  buildServerGoodbye,
  buildServerAuthResult,
  buildServerHistory,
  buildServerGroupCreated,
  buildServerGroups,
  buildServerGroupJoined,
  buildServerMembers,
  buildServerGroupLeft,
  buildServerGroupMessages,
  buildServerGroupMessage,
  buildServerGroupInvited,
  buildServerGroupInvitation,
  buildServerGroupKicked,
  buildServerGroupBanned,
  buildServerGroupUnbanned,
  buildServerGroupStates,
} = require("../common/messages");
const {
  createGroupForUser,
  joinGroupForUser,
  leaveGroupForUser,
  getMembersForUser,
  postGroupMessageForUser,
  getGroupMessagesForUser,
  inviteUserToGroup,
  moderateGroupMember,
  unbanUserFromGroup,
  getGroupStatesForUser,
  listGroupNames,
  disconnectUserFromGroups,
} = require("./groups");
const database = require("./database");
const auth = require("./auth");

// ------------------------------------------------------------------
// 1. Configuration et envoi
// ------------------------------------------------------------------

const HOST = process.env.SERVER_HOST || "127.0.0.1";
const PORT = Number(process.env.SERVER_PORT || "8443");

// Envoi d'un message JSON terminé par un retour à la ligne.
function send(socket, message) {
  socket.write(JSON.stringify(message) + "\n");
}

// Enregistre un message dans l'historique du compte, sans bloquer
// l'envoi : un échec d'écriture est journalisé, pas fatal.
function enregistrerHistorique(userId, kind, message) {
  database.addMessage(userId, kind, JSON.stringify(message)).catch((error) => {
    console.error(`Erreur d'enregistrement : ${error.message}`);
  });
}

// ------------------------------------------------------------------
// 2. Création du serveur et sessions
// ------------------------------------------------------------------
// createServer est exportée pour les tests, qui fournissent leurs
// propres certificat, clé et port. Le démarrage direct, en bas du
// fichier, lit certs/ et les variables d'environnement.

function createServer(options = {}) {
  const key = options.key || fs.readFileSync("certs/server-key.pem");
  const cert = options.cert || fs.readFileSync("certs/server-cert.pem");

  // Annuaire des utilisateurs connectés, propre à ce serveur.
  const clients = new Map();

  const server = tls.createServer({ key, cert }, (socket) => {
    const address = `${socket.remoteAddress}:${socket.remotePort}`;

    // État de la session : identité après authentification,
    // verrou pendant une authentification en cours, tampon TCP.
    let username = null;
    let userId = null;
    let authPending = false;
    let buffer = "";

    console.log(`CONNECTED TLS from ${address}`);

    // --------------------------------------------------------------
    // 3. Authentification
    // --------------------------------------------------------------
    // L'inscription crée le compte sans connecter, la connexion
    // authentifie et enregistre dans l'annuaire. Un seul compte
    // par connexion, un seul endroit à la fois par compte.

    async function gererAuthentification(message) {
      if (username !== null) {
        send(
          socket,
          buildServerAuthResult(false, auth.CODES.ALREADY_AUTHENTICATED),
        );
        return;
      }

      if (authPending) {
        send(socket, buildServerAuthResult(false, auth.CODES.BUSY));
        return;
      }

      authPending = true;

      try {
        const result =
          message.action === ACTIONS.CLIENT_REGISTER
            ? await auth.register(message.name, message.password)
            : await auth.login(message.name, message.password);

        authPending = false;

        if (result.error) {
          send(socket, buildServerAuthResult(false, result.code));
          return;
        }

        if (message.action === ACTIONS.CLIENT_REGISTER) {
          send(socket, buildServerAuthResult(true, result.code));
          return;
        }

        if (clients.has(result.user.name)) {
          send(
            socket,
            buildServerAuthResult(false, auth.CODES.ALREADY_ONLINE),
          );
          return;
        }

        username = result.user.name;
        userId = result.user.id;
        clients.set(username, socket);

        console.log(`Utilisateur authentifié : ${username}`);
        send(socket, buildServerAuthResult(true, result.code));
      } catch (error) {
        authPending = false;

        console.error(`Erreur d'authentification : ${error.message}`);
        send(socket, buildServerAuthResult(false, auth.CODES.SERVER_ERROR));
      }
    }

    // --------------------------------------------------------------
    // 4. Commandes métier
    // --------------------------------------------------------------
    // Tout est refusé avant authentification, sauf register et
    // auth. L'identité vient de la session, jamais du message.

    function handleMessage(message) {
      if (
        message.action === ACTIONS.CLIENT_REGISTER ||
        message.action === ACTIONS.CLIENT_AUTH
      ) {
        gererAuthentification(message);
        return;
      }

      if (username === null) {
        send(socket, buildServerError("Authentification requise."));
        return;
      }

      switch (message.action) {
        case ACTIONS.CLIENT_LIST_CLIENTS: {
          const names = [...clients.keys()].sort((a, b) =>
            a.localeCompare(b),
          );
          send(socket, buildServerClients(names));
          return;
        }

        case ACTIONS.CLIENT_SEND: {
          const destinationName = message.dest?.trim();
          const destinationSocket = clients.get(destinationName);

          if (!destinationSocket) {
            send(
              socket,
              buildServerError(`Utilisateur ${destinationName} introuvable.`),
            );
            return;
          }

          const messagePrive = buildServerMessage(username, message.msg);
          send(destinationSocket, messagePrive);
          enregistrerHistorique(userId, "private", messagePrive);
          return;
        }

        case ACTIONS.CLIENT_BROADCAST: {
          const messageDiffusion = buildServerBroadcast(username, message.msg);

          for (const destinationSocket of clients.values()) {
            send(destinationSocket, messageDiffusion);
          }

          enregistrerHistorique(userId, "broadcast", messageDiffusion);
          return;
        }

        case ACTIONS.CLIENT_HISTORY: {
          const limit = Number.isInteger(message.limit)
            ? Math.min(Math.max(message.limit, 1), 50)
            : 50;

          database
            .listMessages(userId, limit)
            .then((rows) => {
              const items = rows.map((row) => ({
                date: row.created_at,
                kind: row.kind,
                ...JSON.parse(row.body),
              }));

              send(socket, buildServerHistory(items));
            })
            .catch((error) => {
              send(
                socket,
                buildServerError(`Erreur d'historique : ${error.message}`),
              );
            });
          return;
        }

        case ACTIONS.CLIENT_QUIT:
          send(socket, buildServerGoodbye(`Au revoir ${username}`));
          socket.end();
          return;

        case ACTIONS.CLIENT_CREATE_GROUP: {
          const result = createGroupForUser(message.group, username);

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(socket, buildServerGroupCreated(username, result.group.name));
          return;
        }

        case ACTIONS.CLIENT_LIST_GROUPS:
          send(socket, buildServerGroups(listGroupNames()));
          return;

        case ACTIONS.CLIENT_JOIN_GROUP: {
          const result = joinGroupForUser(message.group, username);

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(socket, buildServerGroupJoined(username, result.group.name));
          return;
        }

        case ACTIONS.CLIENT_LIST_MEMBERS: {
          const result = getMembersForUser(message.group, username);

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(socket, buildServerMembers(result.group.name, result.members));
          return;
        }

        case ACTIONS.CLIENT_LEAVE_GROUP: {
          const result = leaveGroupForUser(message.group, username);

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(socket, buildServerGroupLeft(username, result.group.name));
          return;
        }

        case ACTIONS.CLIENT_GROUP_BROADCAST: {
          const result = postGroupMessageForUser(
            message.group,
            username,
            message.msg,
          );

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          const messageGroupe = buildServerGroupMessage(
            result.message.sender,
            result.groupName,
            result.message.msg,
          );

          for (const memberName of result.members) {
            const memberSocket = clients.get(memberName);

            if (memberSocket) {
              send(memberSocket, messageGroupe);
            }
          }
          return;
        }

        case ACTIONS.CLIENT_LIST_GROUP_MESSAGES: {
          const result = getGroupMessagesForUser(message.group, username);

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(
            socket,
            buildServerGroupMessages(result.groupName, result.messages),
          );
          return;
        }

        case ACTIONS.CLIENT_INVITE: {
          const result = inviteUserToGroup(
            message.group,
            username,
            message.dest,
          );

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(
            socket,
            buildServerGroupInvited(
              username,
              result.groupName,
              result.destination,
            ),
          );

          const destinationSocket = clients.get(result.destination);

          if (destinationSocket) {
            send(
              destinationSocket,
              buildServerGroupInvitation(username, result.groupName),
            );
          }
          return;
        }

        case ACTIONS.CLIENT_KICK:
        case ACTIONS.CLIENT_BAN: {
          const result = moderateGroupMember(
            message.group,
            username,
            message.dest,
            message.reason,
            message.action,
          );

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          const reponse =
            message.action === ACTIONS.CLIENT_BAN
              ? buildServerGroupBanned(
                  username,
                  result.groupName,
                  result.destination,
                  result.reason,
                )
              : buildServerGroupKicked(
                  username,
                  result.groupName,
                  result.destination,
                  result.reason,
                );

          send(socket, reponse);
          return;
        }

        case ACTIONS.CLIENT_UNBAN: {
          const result = unbanUserFromGroup(
            message.group,
            username,
            message.dest,
          );

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(
            socket,
            buildServerGroupUnbanned(
              username,
              result.groupName,
              result.destination,
            ),
          );
          return;
        }

        case ACTIONS.CLIENT_LIST_GROUP_STATES: {
          const result = getGroupStatesForUser(message.group, username);

          if (result.error) {
            send(socket, buildServerError(result.error));
            return;
          }

          send(
            socket,
            buildServerGroupStates(result.groupName, result.states),
          );
          return;
        }

        default:
          send(socket, buildServerError("Action inconnue."));
      }
    }

    // Réception avec cadrage : le tampon garde le fragment
    // incomplet, seules les lignes complètes sont traitées.
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");

      let index;

      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);

        if (line === "") {
          continue;
        }

        try {
          handleMessage(JSON.parse(line));
        } catch (error) {
          send(socket, buildServerError(error.message));
        }
      }
    });

    socket.on("error", (error) => {
      console.error(`TLS socket error ${address} : ${error.message}`);
    });

    // --------------------------------------------------------------
    // 5. Fermeture
    // --------------------------------------------------------------

    socket.on("close", () => {
      if (username !== null) {
        clients.delete(username);
        disconnectUserFromGroups(username);

        console.log(`Déconnexion : ${username}`);
      }

      console.log(`CLOSE TLS ${address}`);
    });
  });

  server.on("error", (error) => {
    console.error(`Server TLS error : ${error.message}`);
  });

  return server;
}

// Démarrage direct seulement : base ouverte, puis écoute.
// Importé par les tests, ce fichier ne démarre rien tout seul.
if (require.main === module) {
  const server = createServer();

  server.listen(PORT, HOST, async () => {
    await database.open();
    console.log(`Serveur TLS en écoute sur ${HOST}:${PORT}`);
  });
}

module.exports = { createServer };
