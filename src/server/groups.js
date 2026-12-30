// Logique des groupes de discussion.
//
// Rôle de ce fichier : garder l'état des groupes en mémoire et
// appliquer leurs règles, création, adhésion, messages,
// invitations, modération et journal des événements.
// Il ne connaît ni les sockets, ni le chiffrement, ni les comptes :
// commandes.js traduit les actions réseau en appels à ces fonctions,
// puis leurs résultats en messages serveur.
//
// Convention de retour : chaque fonction métier retourne soit un
// résultat, soit { error: "message" } quand une règle refuse
// l'opération. Aucune exception pour un refus normal.
//
// Plan du fichier :
//   1. État et petites fonctions internes.
//   2. Création, adhésion et départ.
//   3. Consultation et messages.
//   4. Invitations et modération.
//   5. Déconnexion et exports.

// Historique borné : au-delà, les plus anciens messages partent.
const MAX_GROUP_MESSAGES = 100;

// Tous les groupes du serveur, par nom. État en mémoire seulement,
// remis à zéro à chaque création de serveur dans server.js.
const groups = new Map();

// ------------------------------------------------------------------
// 1. État et petites fonctions internes
// ------------------------------------------------------------------

function createGroup(name, creator) {
  const group = {
    name,
    creator,
    members: new Set([creator]),
    invitations: new Map(),
    bans: new Map(),
    messages: [],
    states: [],
  };

  groups.set(name, group);
  return group;
}

function getGroup(name) {
  return groups.get(name);
}

function isMember(group, username) {
  return group.members.has(username);
}

function isBanned(group, username) {
  return group.bans.has(username);
}

// Journal des événements du groupe, consultable par les membres
// avec l'action states.
function addState(group, actor, type, details = {}) {
  group.states.push({
    actor,
    type,
    details,
    timestamp: new Date().toISOString(),
  });
}

// Les noms reçus du réseau peuvent être de n'importe quel type :
// on ne garde qu'une chaîne nettoyée, sinon chaîne vide.
function normaliserNom(rawName) {
  return typeof rawName === "string" ? rawName.trim() : "";
}

// Retrouve un groupe et vérifie que l'utilisateur en est membre.
// Retourne { group } ou { error }, pour éviter de répéter ces
// deux contrôles dans chaque consultation.
function groupePourMembre(rawName, username) {
  const groupName = normaliserNom(rawName);
  const group = getGroup(groupName);

  if (!group) {
    return { error: `Le groupe ${groupName} n'existe pas.` };
  }

  if (!isMember(group, username)) {
    return { error: `Vous n'êtes pas membre du groupe ${groupName}.` };
  }

  return { group };
}

// ------------------------------------------------------------------
// 2. Création, adhésion et départ
// ------------------------------------------------------------------

// Crée un groupe : le créateur en est le premier membre et le
// seul modérateur.
function createGroupForUser(rawName, username) {
  const groupName = normaliserNom(rawName);

  if (groupName === "") {
    return { error: "Nom de groupe invalide." };
  }

  if (groupName.length > 30) {
    return { error: "Nom de groupe trop long." };
  }

  if (groups.has(groupName)) {
    return { error: `Le groupe ${groupName} existe déjà.` };
  }

  const group = createGroup(groupName, username);
  addState(group, username, "group-created");

  return { group };
}

// Rejoint un groupe existant, sauf si banni ou déjà membre.
// Rejoindre consomme une éventuelle invitation en attente.
function joinGroupForUser(rawName, username) {
  const groupName = normaliserNom(rawName);
  const group = getGroup(groupName);

  if (!group) {
    return { error: `Le groupe ${groupName} n'existe pas.` };
  }

  // Via module.exports pour que les tests puissent remplacer
  // isBanned par un double Sinon.
  if (module.exports.isBanned(group, username)) {
    return { error: `Vous êtes banni du groupe ${groupName}.` };
  }

  if (isMember(group, username)) {
    return { error: `Vous êtes déjà membre du groupe ${groupName}.` };
  }

  group.members.add(username);
  group.invitations.delete(username);
  addState(group, username, "user-joined");

  return { group };
}

// Quitte un groupe dont on est membre.
function leaveGroupForUser(rawName, username) {
  const { group, error } = groupePourMembre(rawName, username);

  if (error) {
    return { error };
  }

  group.members.delete(username);
  addState(group, username, "user-left");

  return { group };
}

// ------------------------------------------------------------------
// 3. Consultation et messages
// ------------------------------------------------------------------

// Liste triée des membres, réservée aux membres du groupe.
function getMembersForUser(rawName, username) {
  const { group, error } = groupePourMembre(rawName, username);

  if (error) {
    return { error };
  }

  const members = [...group.members].sort((a, b) => a.localeCompare(b));

  return { group, members };
}

// Enregistre un message de groupe et retourne les membres à qui
// commandes.js doit le livrer.
function postGroupMessageForUser(rawName, username, text) {
  const { group, error } = groupePourMembre(rawName, username);

  if (error) {
    return { error };
  }

  if (typeof text !== "string" || text.trim() === "") {
    return { error: "Message vide ou invalide." };
  }

  const savedMessage = {
    sender: username,
    msg: text,
    date: new Date().toISOString(),
  };

  group.messages.push(savedMessage);

  if (group.messages.length > MAX_GROUP_MESSAGES) {
    group.messages.shift();
  }

  return {
    groupName: group.name,
    members: [...group.members],
    message: savedMessage,
  };
}

// Historique des messages, réservé aux membres. Copie du tableau
// pour que l'appelant ne modifie pas l'état interne.
function getGroupMessagesForUser(rawName, username) {
  const { group, error } = groupePourMembre(rawName, username);

  if (error) {
    return { error };
  }

  return {
    groupName: group.name,
    messages: [...group.messages],
  };
}

// Journal des événements, réservé aux membres.
function getGroupStatesForUser(rawName, username) {
  const { group, error } = groupePourMembre(rawName, username);

  if (error) {
    return { error };
  }

  return {
    groupName: group.name,
    states: [...group.states],
  };
}

// Noms de tous les groupes, triés, pour l'action groups.
function listGroupNames() {
  return [...groups.keys()].sort((a, b) => a.localeCompare(b));
}

// ------------------------------------------------------------------
// 4. Invitations et modération
// ------------------------------------------------------------------
// Seul le créateur invite et modère. Un banni ne peut ni rejoindre
// ni être invité : le ban ferme les deux portes.

// Invite un utilisateur, par le créateur seulement.
// Refuse un déjà membre et un banni, tests à l'appui.
function inviteUserToGroup(rawName, username, rawDestination) {
  const groupName = normaliserNom(rawName);
  const destination = normaliserNom(rawDestination);
  const group = getGroup(groupName);

  if (!group) {
    return { error: `Le groupe ${groupName} n'existe pas.` };
  }

  if (group.creator !== username) {
    return { error: "Seul le créateur peut inviter des utilisateurs." };
  }

  if (destination === "") {
    return { error: "Destinataire invalide." };
  }

  if (isMember(group, destination)) {
    return { error: `${destination} est déjà membre du groupe.` };
  }

  if (isBanned(group, destination)) {
    return { error: `${destination} est banni du groupe.` };
  }

  group.invitations.set(destination, username);
  addState(group, username, "user-invited", { dest: destination });

  return {
    groupName: group.name,
    destination,
  };
}

// Kick retire un membre, ban le retire et l'empêche de revenir.
// Le créateur ne peut pas se modérer lui-même.
function moderateGroupMember(rawName, username, rawDestination, rawReason, action) {
  if (action !== "kick" && action !== "ban") {
    return { error: "Action de modération invalide." };
  }

  const groupName = normaliserNom(rawName);
  const destination = normaliserNom(rawDestination);
  const reason =
    typeof rawReason === "string" && rawReason.trim() !== ""
      ? rawReason.trim()
      : "aucune raison";
  const group = getGroup(groupName);

  if (!group) {
    return { error: `Le groupe ${groupName} n'existe pas.` };
  }

  if (group.creator !== username) {
    return { error: "Seul le créateur peut modérer ce groupe." };
  }

  if (destination === username) {
    return { error: "Vous ne pouvez pas vous modérer vous-même." };
  }

  if (!isMember(group, destination)) {
    return { error: `${destination} n'est pas membre du groupe.` };
  }

  group.members.delete(destination);
  group.invitations.delete(destination);

  if (action === "ban") {
    group.bans.set(destination, reason);
  }

  addState(group, username, action === "ban" ? "user-banned" : "user-kicked", {
    dest: destination,
    reason,
  });

  return {
    groupName: group.name,
    destination,
    reason,
  };
}

// Lève un bannissement, par le créateur seulement.
function unbanUserFromGroup(rawName, username, rawDestination) {
  const groupName = normaliserNom(rawName);
  const destination = normaliserNom(rawDestination);
  const group = getGroup(groupName);

  if (!group) {
    return { error: `Le groupe ${groupName} n'existe pas.` };
  }

  if (group.creator !== username) {
    return { error: "Seul le créateur peut modérer ce groupe." };
  }

  if (!isBanned(group, destination)) {
    return { error: `${destination} n'est pas banni du groupe.` };
  }

  group.bans.delete(destination);
  addState(group, username, "user-unbanned", { dest: destination });

  return {
    groupName: group.name,
    destination,
  };
}

// ------------------------------------------------------------------
// 5. Déconnexion et exports
// ------------------------------------------------------------------

// Quand un utilisateur se déconnecte, on le retire de tous ses
// groupes et on annule ses invitations en attente.
function disconnectUserFromGroups(username) {
  for (const group of groups.values()) {
    if (group.members.has(username)) {
      group.members.delete(username);
      addState(group, username, "user-disconnected");
    }

    group.invitations.delete(username);
  }
}

module.exports = {
  groups,
  createGroup,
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
  disconnectUserFromGroups,
  listGroupNames,
  getGroup,
  isMember,
  isBanned,
  addState,
};
