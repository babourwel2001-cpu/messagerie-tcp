// Constructeurs des messages du protocole.
//
// Rôle de ce fichier : fabriquer les objets échangés entre client
// et serveur, pour qu'ils partagent exactement les mêmes formats.
// Chaque fonction retourne un objet simple, prêt à être chiffré
// dans une enveloppe par crypto.js, ou envoyé en clair pour la
// négociation initiale.
//
// Convention : buildClientX fabrique une demande du client,
// buildServerX une réponse ou une notification du serveur.
// Les noms d'actions viennent de protocol.js, jamais de chaînes
// écrites à la main ici.
//
// Plan du fichier :
//   1. Négociation du canal protégé.
//   2. Messagerie de base.
//   3. Groupes.
//   4. Comptes et historique.

const { ACTIONS } = require("./protocol");
const { CURVE } = require("./crypto");

// ------------------------------------------------------------------
// 1. Négociation du canal protégé
// ------------------------------------------------------------------
// Ces deux messages partent en clair, avant le canal : ils ne
// contiennent que des clés publiques et des nonces.

function buildClientKey(publicKey, clientNonce) {
  return { action: ACTIONS.CLIENT_KEY, curve: CURVE, publicKey, clientNonce };
}

function buildServerKey(publicKey, serverNonce) {
  return { action: ACTIONS.SERVER_KEY, curve: CURVE, publicKey, serverNonce };
}

// ------------------------------------------------------------------
// 2. Messagerie de base
// ------------------------------------------------------------------

function buildClientHello(sender) {
  return { sender, action: ACTIONS.CLIENT_HELLO };
}

function buildServerHello(sender, msg) {
  return { sender, action: ACTIONS.SERVER_HELLO, msg };
}

function buildClientSend(sender, dest, msg) {
  return { sender, dest, msg, action: ACTIONS.CLIENT_SEND };
}

function buildServerMessage(sender, msg) {
  return { sender, action: ACTIONS.SERVER_MESSAGE, msg };
}

function buildClientBroadcast(sender, msg) {
  return { sender, msg, action: ACTIONS.CLIENT_BROADCAST };
}

function buildServerBroadcast(sender, msg) {
  return { sender, action: ACTIONS.SERVER_BROADCAST, msg };
}

function buildClientListClients(sender) {
  return { sender, action: ACTIONS.CLIENT_LIST_CLIENTS };
}

function buildServerClients(clients) {
  return { action: ACTIONS.SERVER_CLIENTS, clients };
}

function buildClientQuit(sender) {
  return { sender, action: ACTIONS.CLIENT_QUIT };
}

function buildServerGoodbye(msg) {
  return { action: ACTIONS.SERVER_GOODBYE, msg };
}

function buildServerUserJoined(sender, msg) {
  return { sender, action: ACTIONS.SERVER_USER_JOINED, msg };
}

function buildServerUserLeft(sender, msg) {
  return { sender, action: ACTIONS.SERVER_USER_LEFT, msg };
}

// Erreur métier : refus propre, sans fermer la connexion.
function buildServerError(msg) {
  return { action: ACTIONS.SERVER_ERROR, msg };
}

// ------------------------------------------------------------------
// 3. Groupes
// ------------------------------------------------------------------
// Les réponses serveur portent souvent un msg lisible, affiché
// tel quel par le client, en plus des champs structurés.

function buildClientCreateGroup(sender, group) {
  return { sender, group, action: ACTIONS.CLIENT_CREATE_GROUP };
}

function buildServerGroupCreated(sender, group) {
  return {
    sender,
    group,
    action: ACTIONS.SERVER_GROUP_CREATED,
    msg: `Groupe ${group} créé par ${sender}`,
  };
}

function buildClientListGroups(name) {
  return { name, action: ACTIONS.CLIENT_LIST_GROUPS };
}

function buildServerGroups(groups) {
  return { action: ACTIONS.SERVER_GROUPS, groups };
}

function buildClientJoinGroup(sender, group) {
  return { sender, group, action: ACTIONS.CLIENT_JOIN_GROUP };
}

function buildServerGroupJoined(sender, group) {
  return {
    sender,
    group,
    action: ACTIONS.SERVER_GROUP_JOINED,
    msg: `${sender} a rejoint le groupe ${group}`,
  };
}

function buildClientListMembers(sender, group) {
  return { sender, group, action: ACTIONS.CLIENT_LIST_MEMBERS };
}

function buildServerMembers(group, members) {
  return { group, action: ACTIONS.SERVER_MEMBERS, members };
}

function buildClientLeaveGroup(sender, group) {
  return { sender, group, action: ACTIONS.CLIENT_LEAVE_GROUP };
}

function buildServerGroupLeft(sender, group) {
  return {
    sender,
    group,
    action: ACTIONS.SERVER_GROUP_LEFT,
    msg: `${sender} a quitté le groupe ${group}`,
  };
}

function buildClientGroupBroadcast(sender, group, msg) {
  return { sender, group, msg, action: ACTIONS.CLIENT_GROUP_BROADCAST };
}

function buildServerGroupMessage(sender, group, msg) {
  return { sender, group, msg, action: ACTIONS.SERVER_GROUP_MESSAGE };
}

function buildClientListGroupMessages(sender, group) {
  return { sender, group, action: ACTIONS.CLIENT_LIST_GROUP_MESSAGES };
}

function buildServerGroupMessages(group, messages) {
  return { group, action: ACTIONS.SERVER_GROUP_MESSAGES, messages };
}

function buildClientInvite(sender, group, dest) {
  return { sender, group, dest, action: ACTIONS.CLIENT_INVITE };
}

// Confirmation pour le créateur qui invite.
function buildServerGroupInvited(sender, group, dest) {
  return {
    sender,
    group,
    dest,
    action: ACTIONS.SERVER_GROUP_INVITED,
    msg: `${sender} a invité ${dest} dans le groupe ${group}`,
  };
}

// Notification pour l'invité connecté.
function buildServerGroupInvitation(sender, group) {
  return {
    sender,
    group,
    action: ACTIONS.SERVER_GROUP_INVITATION,
    msg: `${sender} t'a invité dans le groupe ${group}`,
  };
}

function buildClientKick(sender, group, dest, reason) {
  return { sender, group, dest, reason, action: ACTIONS.CLIENT_KICK };
}

function buildClientBan(sender, group, dest, reason) {
  return { sender, group, dest, reason, action: ACTIONS.CLIENT_BAN };
}

function buildClientUnban(sender, group, dest) {
  return { sender, group, dest, action: ACTIONS.CLIENT_UNBAN };
}

function buildServerGroupKicked(sender, group, dest, reason) {
  return {
    sender,
    group,
    dest,
    reason,
    action: ACTIONS.SERVER_GROUP_KICKED,
    msg: `${sender} a exclu ${dest} du groupe ${group} : ${reason}`,
  };
}

function buildServerGroupBanned(sender, group, dest, reason) {
  return {
    sender,
    group,
    dest,
    reason,
    action: ACTIONS.SERVER_GROUP_BANNED,
    msg: `${sender} a banni ${dest} du groupe ${group} : ${reason}`,
  };
}

function buildServerGroupUnbanned(sender, group, dest) {
  return {
    sender,
    group,
    dest,
    action: ACTIONS.SERVER_GROUP_UNBANNED,
    msg: `${sender} a levé le bannissement de ${dest} dans le groupe ${group}`,
  };
}

function buildClientListGroupStates(sender, group) {
  return { sender, group, action: ACTIONS.CLIENT_LIST_GROUP_STATES };
}

function buildServerGroupStates(group, states) {
  return { group, action: ACTIONS.SERVER_GROUP_STATES, states };
}

// ------------------------------------------------------------------
// 4. Comptes et historique
// ------------------------------------------------------------------

// Résultat d'une inscription ou d'une connexion, avec code précis.
function buildServerAuthResult(ok, code) {
  return { action: ACTIONS.SERVER_AUTH_RESULT, ok, code };
}

function buildClientHistory(limit) {
  return { action: ACTIONS.CLIENT_HISTORY, limit };
}

function buildServerHistory(items) {
  return { action: ACTIONS.SERVER_HISTORY, items };
}

module.exports = {
  buildClientKey,
  buildServerKey,
  buildClientHello,
  buildServerHello,
  buildClientSend,
  buildServerMessage,
  buildClientBroadcast,
  buildServerBroadcast,
  buildClientListClients,
  buildServerClients,
  buildClientQuit,
  buildServerGoodbye,
  buildServerUserJoined,
  buildServerUserLeft,
  buildServerError,
  buildClientCreateGroup,
  buildServerGroupCreated,
  buildClientListGroups,
  buildServerGroups,
  buildClientJoinGroup,
  buildServerGroupJoined,
  buildClientListMembers,
  buildServerMembers,
  buildClientLeaveGroup,
  buildServerGroupLeft,
  buildClientGroupBroadcast,
  buildServerGroupMessage,
  buildClientListGroupMessages,
  buildServerGroupMessages,
  buildClientInvite,
  buildServerGroupInvited,
  buildServerGroupInvitation,
  buildClientKick,
  buildClientBan,
  buildClientUnban,
  buildServerGroupKicked,
  buildServerGroupBanned,
  buildServerGroupUnbanned,
  buildClientListGroupStates,
  buildServerGroupStates,
  buildServerAuthResult,
  buildClientHistory,
  buildServerHistory,
};
