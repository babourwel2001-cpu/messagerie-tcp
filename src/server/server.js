// Serveur TCP de la messagerie.
//
// Rôle de ce fichier : accepter les connexions, négocier le canal
// protégé ECDH et HKDF avec chaque client, authentifier les
// comptes, puis traiter les actions reçues dans le canal.
// La logique des groupes vit dans groups.js, les comptes dans
// auth.js et database.js, le protocole et la cryptographie dans
// src/common. Les tests créent le serveur avec createServer sans
// écouter immédiatement, le démarrage manuel est en fin de fichier.
//
// Plan du fichier :
//   1. Imports et petites fonctions partagées.
//   2. createServer : état du serveur et ouverture de la base.
//   3. Par connexion : négociation, authentification, envois protégés.
//   4. Réception des données : cadrage, canal, actions métier.
//   5. Fermeture, arrêt du serveur, démarrage manuel.

const net = require("node:net");

const database = require("./database");
const auth = require("./auth");

// Constructeurs des messages envoyés par le serveur, définis dans
// src/common/messages.js pour que client et serveur partagent
// exactement le même format.
const {
  buildServerAuthResult,
  buildServerHistory,
  buildServerKey,
  buildServerError,
  buildServerMessage,
  buildServerBroadcast,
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

// Module des groupes : son état est remis à zéro à chaque création
// de serveur, pour que les tests partent d'un état neuf.
const groupsModule = require("./groups");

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
} = groupsModule;

// Négociation ECDH, dérivation HKDF, enveloppes protégées et cadrage.
const {
  createKeyExchange,
  deriverClesSession,
  creerEnveloppe,
  ouvrirEnveloppe,
  encoderEnveloppe,
  extraireEnveloppes,
} = require("../common/crypto");

const { validateClientKey } = require("../common/negociation");

// ------------------------------------------------------------------
// 1. Petites fonctions partagées
// ------------------------------------------------------------------

// Séquence locale, propre à une direction et à une connexion.
// Elle sert à refuser les rejeux : chaque enveloppe reçue doit
// porter exactement le numéro suivant.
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

// Envoi d'un message JSON encodé en enveloppe cadrée sur la socket.
function send(socket, message) {
  socket.write(encoderEnveloppe(message));
}

// ------------------------------------------------------------------
// 2. Création du serveur
// ------------------------------------------------------------------

// Crée un serveur neuf, SANS le lancer : l'appelant choisit le port
// et le moment de l'écoute.
//   dbFile : fichier SQLite à utiliser, par défaut celui de database.js.
// Chaque appel a ses propres clients, ses propres groupes et sa
// propre ouverture de base, ce qui rend les tests indépendants.
function createServer({ dbFile } = {}) {
  // Toutes les connexions ouvertes, pour pouvoir les fermer à
  // l'arrêt du serveur.
  const connexions = new Set();

  // Annuaire des utilisateurs connectés, propre à CE serveur.
  // Chaque entrée contient le socket, les clés de session
  // et le compteur de séquence serveur vers client.
  const clients = new Map();

  // Les groupes vivent dans groups.js : on repart d'un état vide.
  groupsModule.groups.clear();

  // La base est ouverte à la demande, une seule fois par serveur,
  // avec le fichier du test ou le fichier par défaut.
  // register et auth l'attendent avant de s'en servir.
  let baseOuverte = null;

  function ouvrirBase() {
    if (baseOuverte === null) {
      baseOuverte = database.open(dbFile);
    }

    return baseOuverte;
  }

  // ----------------------------------------------------------------
  // 3. Une connexion client
  // ----------------------------------------------------------------

  const server = net.createServer((socket) => {
    connexions.add(socket);
    socket.on("close", () => connexions.delete(socket));

    const address = `${socket.remoteAddress}:${socket.remotePort}`;

    // État de la connexion : tampon de réception, identité une fois
    // authentifié, et verrou pour éviter deux authentifications
    // simultanées sur la même connexion.
    let pending = Buffer.alloc(0);
    let username = null;
    let userId = null;
    let authPending = false;

    // Négociation ECDH, propre à chaque connexion.
    let etatNegociation = "attente-cle";
    let echange = null;
    let secretPartage = null;
    let clientNonce = null;
    let serverNonce = null;

    // Clés dérivées avec HKDF, et séquences indépendantes dans
    // chaque direction.
    let clesSession = null;
    let sequenceClient = null;
    let sequenceServeur = null;

    // Un client qui ne termine pas la négociation en 10 secondes
    // est déconnecté, pour ne pas garder des sockets ouvertes.
    const delaiNegociation = setTimeout(() => {
      console.error(`Négociation expirée : ${address}`);
      socket.destroy();
    }, 10000);

    // Nettoie les données sensibles lors d'une erreur ou d'une
    // fermeture : les clés sont écrasées en mémoire.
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

    // Avant l'authentification, le serveur ne connaît pas encore le
    // nom du client. Le destinataire est alors l'expéditeur de la
    // dernière enveloppe valide reçue, vérifiée par le HMAC, ou
    // « client » si rien n'a encore été reçu.
    let expediteurRecu = null;

    // Chiffre et authentifie une réponse pour CE client avant l'envoi.
    function envoyerProtege(message) {
      const enveloppe = creerEnveloppe(
        clesSession,
        "server",
        username ?? expediteurRecu ?? "client",
        sequenceServeur.prochaine(),
        JSON.stringify(message),
      );

      send(socket, enveloppe);
    }

    // Inscription et connexion sur le canal protégé.
    // L'inscription crée le compte sans connecter automatiquement,
    // la connexion authentifie et enregistre la session.
    async function gererAuthentification(message) {
      if (etatNegociation !== "canal-actif") {
        envoyerProtege(
          buildServerAuthResult(false, auth.CODES.INSECURE_CHANNEL),
        );
        return;
      }

      if (username !== null) {
        envoyerProtege(
          buildServerAuthResult(false, auth.CODES.ALREADY_AUTHENTICATED),
        );
        return;
      }

      if (authPending) {
        envoyerProtege(buildServerAuthResult(false, auth.CODES.BUSY));
        return;
      }

      authPending = true;

      // Le nom du message n'est pas utilisé comme destinataire :
      // il peut être invalide, vide ou trop long, et ferait échouer
      // la construction de l'enveloppe.
      function envoyerResultat(ok, code) {
        envoyerProtege(buildServerAuthResult(ok, code));
      }

      try {
        await ouvrirBase();

        const result =
          message.action === "register"
            ? await auth.register(message.name, message.password)
            : await auth.login(message.name, message.password);

        authPending = false;

        if (result.error) {
          envoyerResultat(false, result.code);
          return;
        }

        if (message.action === "register") {
          envoyerResultat(true, result.code);
          return;
        }

        if (clients.has(result.user.name)) {
          envoyerResultat(false, auth.CODES.ALREADY_ONLINE);
          return;
        }

        username = result.user.name;
        userId = result.user.id;

        clients.set(username, {
          socket,
          clesSession,
          sequenceServeur,
        });

        console.error(`Utilisateur authentifié : ${username}`);
        envoyerResultat(true, result.code);
      } catch (error) {
        authPending = false;
        console.error(`Erreur d'authentification : ${error.message}`);
        envoyerResultat(false, auth.CODES.SERVER_ERROR);
      }
    }

    // Retrouve le nom associé à une session enregistrée.
    function getUsernameDe(clientSession) {
      for (const [nom, session] of clients.entries()) {
        if (session === clientSession) {
          return nom;
        }
      }

      throw new Error("Session introuvable.");
    }

    // Chiffre et authentifie un message pour un autre utilisateur,
    // avec les clés et la séquence propres à sa connexion.
    function envoyerProtegeA(clientSession, message) {
      const enveloppe = creerEnveloppe(
        clientSession.clesSession,
        username,
        getUsernameDe(clientSession),
        clientSession.sequenceServeur.prochaine(),
        JSON.stringify(message),
      );

      send(clientSession.socket, enveloppe);
    }

    console.error(`CONNECTED from ${address}`);

    // ----------------------------------------------------------------
    // 4. Réception des données
    // ----------------------------------------------------------------
    // TCP transporte un flux d'octets : un événement data peut
    // contenir un fragment d'enveloppe ou plusieurs enveloppes.
    // On accumule dans pending, on extrait les enveloppes complètes,
    // puis on traite chacune dans l'ordre.

    socket.on("data", async (chunk) => {
      try {
        pending = Buffer.concat([pending, chunk]);

        const resultat = extraireEnveloppes(pending);
        pending = resultat.reste;

        for (const enveloppe of resultat.enveloppes) {
          // Première enveloppe : la clé publique du client.
          // On calcule le secret ECDH, on dérive les clés HKDF,
          // on répond avec notre clé publique, le canal est actif.
          if (etatNegociation === "attente-cle") {
            try {
              const donnees = validateClientKey(enveloppe);

              echange = createKeyExchange();
              clientNonce = donnees.nonce;
              serverNonce = Buffer.from(echange.nonce, "base64");

              secretPartage = echange.computeSecret(
                donnees.publicKey.toString("base64"),
              );

              clesSession = deriverClesSession(
                secretPartage,
                clientNonce,
                serverNonce,
              );

              // Le secret partagé ne sert plus après dérivation.
              secretPartage.fill(0);
              secretPartage = null;

              send(socket, buildServerKey(echange.publicKey, echange.nonce));

              etatNegociation = "canal-actif";
              clearTimeout(delaiNegociation);
              echange = null;

              sequenceClient = creerCompteurSequence();
              sequenceServeur = creerCompteurSequence();

              console.error(
                `ECDH et HKDF terminés : ${address}. Canal protégé actif.`,
              );
            } catch (error) {
              console.error(
                `Négociation refusée : ${address} : ${error.message}`,
              );
              socket.destroy();
              return;
            }

            continue;
          }

          if (etatNegociation !== "canal-actif") {
            console.error(`Message inattendu : ${address}`);
            socket.destroy();
            return;
          }

          // Canal actif : on vérifie la séquence, on ouvre
          // l'enveloppe, HMAC et déchiffrement, puis on traite
          // l'action. Toute enveloppe invalide ferme la connexion,
          // avant d'exécuter la moindre commande.
          try {
            sequenceClient.verifier(enveloppe.sequence);

            const message = JSON.parse(
              ouvrirEnveloppe(clesSession, enveloppe),
            );

            expediteurRecu = enveloppe.sender;

            // Inscription et connexion.
            if (message.action === "register" || message.action === "auth") {
              gererAuthentification(message);
              continue;
            }

            // L'ancien enregistrement par client-hello est remplacé
            // par l'authentification sur le canal protégé.
            if (message.action === "client-hello") {
              envoyerProtege(buildServerError("Authentification requise."));
              continue;
            }

            // Toutes les commandes métier requièrent un client
            // authentifié.
            if (username === null) {
              envoyerProtege(buildServerError("Client non enregistré."));
              continue;
            }

            // ------------------------------------------------------
            // Messagerie de base
            // ------------------------------------------------------

            // Liste les utilisateurs connectés.
            if (message.action === "client-list-clients") {
              const names = [...clients.keys()].sort((a, b) =>
                a.localeCompare(b),
              );

              envoyerProtege({ action: "server-clients", clients: names });
              continue;
            }

            // Historique du compte authentifié, limité à 50 entrées.
            // Une panne de base ne doit pas couper la session :
            // on répond par une erreur et on continue.
            if (message.action === "history") {
              const limit = Number.isInteger(message.limit)
                ? Math.min(Math.max(message.limit, 1), 50)
                : 50;

              try {
                const rows = await database.listMessages(userId, limit);

                const items = rows.map((row) => ({
                  date: row.created_at,
                  kind: row.kind,
                  ...JSON.parse(row.body),
                }));

                envoyerProtege(buildServerHistory(items));
              } catch (error) {
                console.error(`Historique indisponible : ${error.message}`);

                if (!socket.destroyed) {
                  envoyerProtege(buildServerError("Historique indisponible."));
                }
              }

              continue;
            }

            // Message privé à un autre utilisateur connecté.
            // Le message est aussi enregistré dans l'historique
            // du compte expéditeur, sans bloquer l'envoi si
            // l'enregistrement échoue.
            if (message.action === "client-send") {
              if (
                typeof message.dest !== "string" ||
                message.dest.trim() === ""
              ) {
                envoyerProtege(buildServerError("Destinataire invalide."));
                continue;
              }

              if (
                typeof message.msg !== "string" ||
                message.msg.trim() === ""
              ) {
                envoyerProtege(buildServerError("Message vide ou invalide."));
                continue;
              }

              const destinationName = message.dest.trim();
              const destinationSession = clients.get(destinationName);

              if (!destinationSession) {
                envoyerProtege(
                  buildServerError(`Utilisateur ${destinationName} introuvable.`),
                );
                continue;
              }

              envoyerProtegeA(
                destinationSession,
                buildServerMessage(username, message.msg),
              );

              database
                .addMessage(
                  userId,
                  "private",
                  JSON.stringify(buildServerMessage(username, message.msg)),
                )
                .catch((error) => {
                  console.error(`Erreur d'enregistrement : ${error.message}`);
                });

              continue;
            }

            // Diffusion à tous les utilisateurs connectés,
            // expéditeur compris, chacun avec sa propre enveloppe.
            if (message.action === "client-broadcast") {
              if (
                typeof message.msg !== "string" ||
                message.msg.trim() === ""
              ) {
                envoyerProtege(buildServerError("Message vide ou invalide."));
                continue;
              }

              const messageDiffusion = buildServerBroadcast(
                username,
                message.msg,
              );

              for (const sessionDestinataire of clients.values()) {
                envoyerProtegeA(sessionDestinataire, messageDiffusion);
              }

              database
                .addMessage(
                  userId,
                  "broadcast",
                  JSON.stringify(messageDiffusion),
                )
                .catch((error) => {
                  console.error(`Erreur d'enregistrement : ${error.message}`);
                });

              continue;
            }

            // Départ volontaire : on répond, puis on ferme proprement.
            if (message.action === "client-quit") {
              envoyerProtege({
                action: "server-goodbye",
                msg: `Au revoir ${username}`,
              });

              socket.end();
              continue;
            }

            // ------------------------------------------------------
            // Groupes
            // ------------------------------------------------------
            // La logique et les droits vivent dans groups.js.
            // Ici, on traduit l'action en appel, puis le résultat
            // en message serveur. Une erreur de règle devient un
            // server-error, sans fermer la connexion.

            // Crée un groupe, le créateur en est membre et modérateur.
            if (message.action === "cgroupe") {
              const result = createGroupForUser(message.group, username);

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerGroupCreated(username, result.group.name),
              );
              continue;
            }

            // Liste les groupes existants.
            if (message.action === "groups") {
              envoyerProtege(buildServerGroups(listGroupNames()));
              continue;
            }

            // Rejoint un groupe, sauf si banni ou déjà membre.
            if (message.action === "join") {
              const result = joinGroupForUser(message.group, username);

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerGroupJoined(username, result.group.name),
              );
              continue;
            }

            // Liste les membres, réservé aux membres du groupe.
            if (message.action === "members") {
              const result = getMembersForUser(message.group, username);

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerMembers(result.group.name, result.members),
              );
              continue;
            }

            // Quitte un groupe.
            if (message.action === "leave") {
              const result = leaveGroupForUser(message.group, username);

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerGroupLeft(username, result.group.name),
              );
              continue;
            }

            // Message dans un groupe : livré aux membres connectés,
            // chacun avec sa propre enveloppe protégée.
            if (message.action === "gbroadcast") {
              const result = postGroupMessageForUser(
                message.group,
                username,
                message.msg,
              );

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              const messageGroupe = buildServerGroupMessage(
                result.message.sender,
                result.groupName,
                result.message.msg,
              );

              for (const memberName of result.members) {
                const sessionMembre = clients.get(memberName);

                if (sessionMembre) {
                  envoyerProtegeA(sessionMembre, messageGroupe);
                }
              }

              continue;
            }

            // Historique des messages d'un groupe, membres seulement.
            if (message.action === "msgs") {
              const result = getGroupMessagesForUser(message.group, username);

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerGroupMessages(result.groupName, result.messages),
              );
              continue;
            }

            // Invitation par le créateur. L'invité connecté reçoit
            // aussi une notification dans son canal.
            if (message.action === "invite") {
              const result = inviteUserToGroup(
                message.group,
                username,
                message.dest,
              );

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerGroupInvited(
                  username,
                  result.groupName,
                  result.destination,
                ),
              );

              const destinationSession = clients.get(result.destination);

              if (destinationSession) {
                envoyerProtegeA(
                  destinationSession,
                  buildServerGroupInvitation(username, result.groupName),
                );
              }

              continue;
            }

            // Modération par le créateur : kick retire, ban retire
            // et empêche de rejoindre ou d'être invité à nouveau.
            if (message.action === "kick" || message.action === "ban") {
              const result = moderateGroupMember(
                message.group,
                username,
                message.dest,
                message.reason,
                message.action,
              );

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              const reponse =
                message.action === "ban"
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

              envoyerProtege(reponse);
              continue;
            }

            // Lève un bannissement, créateur seulement.
            if (message.action === "unban") {
              const result = unbanUserFromGroup(
                message.group,
                username,
                message.dest,
              );

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerGroupUnbanned(
                  username,
                  result.groupName,
                  result.destination,
                ),
              );
              continue;
            }

            // Journal des événements du groupe, membres seulement.
            if (message.action === "states") {
              const result = getGroupStatesForUser(message.group, username);

              if (result.error) {
                envoyerProtege(buildServerError(result.error));
                continue;
              }

              envoyerProtege(
                buildServerGroupStates(result.groupName, result.states),
              );
              continue;
            }

            // Action inconnue : erreur propre, connexion conservée.
            envoyerProtege(buildServerError("Action inconnue."));
          } catch (error) {
            // Enveloppe altérée, rejouée ou illisible : on ferme
            // avant d'exécuter la moindre commande.
            console.error(
              `Message protégé invalide : ${address} : ${error.message}`,
            );
            socket.destroy();
            return;
          }
        }
      } catch (error) {
        console.error(
          `Message ou cadrage invalide : ${address} : ${error.message}`,
        );
        socket.destroy();
      }
    });

    // ----------------------------------------------------------------
    // 5. Fermeture de la connexion
    // ----------------------------------------------------------------

    socket.on("error", (error) => {
      nettoyerNegociation();
      console.error(`Socket error from ${address}: ${error.message}`);
    });

    socket.on("close", () => {
      nettoyerNegociation();
      console.error(`CLOSE ${address}, username =`, username);

      const session = username !== null ? clients.get(username) : null;

      // On ne retire le nom que si cette socket est bien celle
      // enregistrée, pour ne pas déconnecter une reconnexion.
      if (session && session.socket === socket) {
        clients.delete(username);
        disconnectUserFromGroups(username);
        console.error(`Nom retiré : ${username}`);
      }

      console.error("Noms restants :", [...clients.keys()]);
    });
  });

  server.on("error", (error) => {
    console.error(`Server error: ${error.message}`);
  });

  // Ouvre la base tout de suite au lancement manuel : une erreur
  // de base se voit au démarrage, pas à la première connexion.
  server.ouvrirBase = ouvrirBase;

  // Arrêt complet : plus de nouvelles connexions, connexions
  // existantes fermées, puis base fermée si elle était ouverte.
  server.arreter = async function arreter() {
    for (const socket of connexions) {
      socket.destroy();
    }

    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }

    if (baseOuverte !== null) {
      await baseOuverte.catch(() => {});
      baseOuverte = null;
      await database.close();
    }

    groupsModule.groups.clear();
  };

  return server;
}

module.exports = { createServer };

// ------------------------------------------------------------------
// Démarrage manuel : node src/server/server.js
// Jamais lors d'un require par un test.
// ------------------------------------------------------------------

if (require.main === module) {
  const HOST = process.env.SERVER_HOST || "127.0.0.1";
  const PORT = Number(process.env.SERVER_PORT || "8080");

  // Le port 0 demande au système d'attribuer un port libre.
  // Le port réellement utilisé est annoncé dans « Listening on ».
  if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
    console.error("SERVER_PORT doit être un entier entre 0 et 65535.");
    process.exit(1);
  }

  const server = createServer();
  let arretEnCours = false;

  async function arreterProprement(signal) {
    if (arretEnCours) {
      return;
    }

    arretEnCours = true;
    console.error(`Arrêt demandé (${signal}).`);

    try {
      await server.arreter();
    } catch (error) {
      console.error(`Arrêt incomplet : ${error.message}`);
    }

    console.error("Serveur arrêté.");
    process.exit(0);
  }

  process.on("SIGTERM", () => arreterProprement("SIGTERM"));
  process.on("SIGINT", () => arreterProprement("SIGINT"));

  server
    .ouvrirBase()
    .then(
      () =>
        new Promise((resolve, reject) => {
          server.once("error", reject);

          server.listen(PORT, HOST, () => {
            server.off("error", reject);
            resolve();
          });
        }),
    )
    .then(() => {
      console.error(`Listening on ${HOST}:${server.address().port}`);
    })
    .catch((error) => {
      console.error(`Démarrage impossible : ${error.message}`);
      process.exit(1);
    });
}
