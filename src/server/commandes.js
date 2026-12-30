// Traitement des actions métier de la messagerie.
//
// Rôle de ce fichier : exécuter une action déjà reçue, déchiffrée
// et authentifiée par server.js, puis répondre dans le canal
// protégé. Il ne connaît ni les sockets brutes, ni la négociation
// ECDH, ni les clés : server.js lui passe un contexte.
//
// Contexte attendu :
//   message          action reçue, objet déjà analysé
//   username, userId identité authentifiée de l'expéditeur
//   clients          annuaire des sessions connectées
//   envoyerProtege   répond à l'expéditeur dans son canal
//   envoyerProtegeA  envoie à une autre session connectée
//   fermerConnexion  ferme proprement la connexion, client-quit
//   estDetruite      vrai si la socket est déjà détruite
//
// La logique et les droits des groupes vivent dans groups.js,
// l'historique dans database.js, les formats dans src/common.

const database = require("./database");

const {
  buildServerHistory,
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
} = require("./groups");

async function traiterCommande(contexte) {
  const {
    message,
    username,
    userId,
    clients,
    envoyerProtege,
    envoyerProtegeA,
    fermerConnexion,
    estDetruite,
  } = contexte;

  // ------------------------------------------------------
  // Messagerie de base
  // ------------------------------------------------------

  // Liste les utilisateurs connectés.
  if (message.action === "client-list-clients") {
    const names = [...clients.keys()].sort((a, b) =>
      a.localeCompare(b),
    );

    envoyerProtege({ action: "server-clients", clients: names });
    return;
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

      if (!estDetruite()) {
        envoyerProtege(buildServerError("Historique indisponible."));
      }
    }

    return;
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
      return;
    }

    if (
      typeof message.msg !== "string" ||
      message.msg.trim() === ""
    ) {
      envoyerProtege(buildServerError("Message vide ou invalide."));
      return;
    }

    const destinationName = message.dest.trim();
    const destinationSession = clients.get(destinationName);

    if (!destinationSession) {
      envoyerProtege(
        buildServerError(`Utilisateur ${destinationName} introuvable.`),
      );
      return;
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

    return;
  }

  // Diffusion à tous les utilisateurs connectés,
  // expéditeur compris, chacun avec sa propre enveloppe.
  if (message.action === "client-broadcast") {
    if (
      typeof message.msg !== "string" ||
      message.msg.trim() === ""
    ) {
      envoyerProtege(buildServerError("Message vide ou invalide."));
      return;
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

    return;
  }

  // Départ volontaire : on répond, puis on ferme proprement.
  if (message.action === "client-quit") {
    envoyerProtege({
      action: "server-goodbye",
      msg: `Au revoir ${username}`,
    });

    fermerConnexion();
    return;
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
      return;
    }

    envoyerProtege(
      buildServerGroupCreated(username, result.group.name),
    );
    return;
  }

  // Liste les groupes existants.
  if (message.action === "groups") {
    envoyerProtege(buildServerGroups(listGroupNames()));
    return;
  }

  // Rejoint un groupe, sauf si banni ou déjà membre.
  if (message.action === "join") {
    const result = joinGroupForUser(message.group, username);

    if (result.error) {
      envoyerProtege(buildServerError(result.error));
      return;
    }

    envoyerProtege(
      buildServerGroupJoined(username, result.group.name),
    );
    return;
  }

  // Liste les membres, réservé aux membres du groupe.
  if (message.action === "members") {
    const result = getMembersForUser(message.group, username);

    if (result.error) {
      envoyerProtege(buildServerError(result.error));
      return;
    }

    envoyerProtege(
      buildServerMembers(result.group.name, result.members),
    );
    return;
  }

  // Quitte un groupe.
  if (message.action === "leave") {
    const result = leaveGroupForUser(message.group, username);

    if (result.error) {
      envoyerProtege(buildServerError(result.error));
      return;
    }

    envoyerProtege(
      buildServerGroupLeft(username, result.group.name),
    );
    return;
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
      return;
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

    return;
  }

  // Historique des messages d'un groupe, membres seulement.
  if (message.action === "msgs") {
    const result = getGroupMessagesForUser(message.group, username);

    if (result.error) {
      envoyerProtege(buildServerError(result.error));
      return;
    }

    envoyerProtege(
      buildServerGroupMessages(result.groupName, result.messages),
    );
    return;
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
      return;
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

    return;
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
      return;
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
    return;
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
      return;
    }

    envoyerProtege(
      buildServerGroupUnbanned(
        username,
        result.groupName,
        result.destination,
      ),
    );
    return;
  }

  // Journal des événements du groupe, membres seulement.
  if (message.action === "states") {
    const result = getGroupStatesForUser(message.group, username);

    if (result.error) {
      envoyerProtege(buildServerError(result.error));
      return;
    }

    envoyerProtege(
      buildServerGroupStates(result.groupName, result.states),
    );
    return;
  }

  // Action inconnue : erreur propre, connexion conservée.
  envoyerProtege(buildServerError("Action inconnue."));

}

module.exports = { traiterCommande };
