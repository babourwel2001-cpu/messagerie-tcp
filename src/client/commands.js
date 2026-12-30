// Conversion des commandes saisies par l'utilisateur en objets
// du protocole, sans accès au réseau.
//
// Rôle de ce fichier : traduire une ligne tapée dans le client,
// par exemple « s;alice;salut », en message prêt à envoyer.
// Il ne connaît ni les sockets, ni le chiffrement, ni l'affichage :
// les clients appellent parseCommand, puis envoient le résultat.
//
// Convention : une ligne vide retourne null, rien à envoyer.
// Une commande mal formée lève une erreur avec son usage exact,
// que le client affiche à l'utilisateur.
//
// Les champs sont séparés par des points-virgules. Le texte d'un
// message peut lui-même en contenir : on recolle la fin de ligne.

const {
  buildClientSend,
  buildClientBroadcast,
  buildClientListClients,
  buildClientQuit,
  buildClientCreateGroup,
  buildClientListGroups,
  buildClientJoinGroup,
  buildClientListMembers,
  buildClientLeaveGroup,
  buildClientGroupBroadcast,
  buildClientListGroupMessages,
  buildClientInvite,
  buildClientKick,
  buildClientBan,
  buildClientUnban,
  buildClientListGroupStates,
  buildClientHistory,
} = require("../common/messages");

// Champ numéro index, nettoyé, ou chaîne vide si absent.
function champ(parts, index) {
  return parts[index]?.trim() || "";
}

// Tout ce qui suit le champ index, recollé avec ses points-virgules,
// pour les messages et les raisons qui peuvent en contenir.
function finDeLigne(parts, index) {
  return parts.slice(index).join(";").trim();
}

function parseCommand(line, name) {
  if (line.trim() === "") {
    return null;
  }

  const parts = line.split(";");
  const commande = parts[0];

  switch (commande) {
    // Messagerie de base.
    case "q":
      return buildClientQuit(name);

    case "s": {
      const destination = champ(parts, 1);
      const text = finDeLigne(parts, 2);

      if (!destination || !text) {
        throw new Error("Usage : s;destinataire;message");
      }

      return buildClientSend(name, destination, text);
    }

    case "b": {
      const text = finDeLigne(parts, 1);

      if (!text) {
        throw new Error("Usage : b;message");
      }

      return buildClientBroadcast(name, text);
    }

    case "ls":
      return buildClientListClients(name);

    // Groupes.
    case "cg": {
      const groupName = champ(parts, 1);

      if (!groupName) {
        throw new Error("Usage : cg;nom_du_groupe");
      }

      return buildClientCreateGroup(name, groupName);
    }

    case "groups":
      return buildClientListGroups(name);

    case "j": {
      const groupName = champ(parts, 1);

      if (!groupName) {
        throw new Error("Usage : j;nom_du_groupe");
      }

      return buildClientJoinGroup(name, groupName);
    }

    case "members": {
      const groupName = champ(parts, 1);

      if (!groupName) {
        throw new Error("Usage : members;nom_du_groupe");
      }

      return buildClientListMembers(name, groupName);
    }

    case "leave": {
      const groupName = champ(parts, 1);

      if (!groupName) {
        throw new Error("Usage : leave;nom_du_groupe");
      }

      return buildClientLeaveGroup(name, groupName);
    }

    case "bg": {
      const groupName = champ(parts, 1);
      const text = finDeLigne(parts, 2);

      if (!groupName || !text) {
        throw new Error("Usage : bg;nom_du_groupe;message");
      }

      return buildClientGroupBroadcast(name, groupName, text);
    }

    case "messages": {
      const groupName = champ(parts, 1);

      if (!groupName) {
        throw new Error("Usage : messages;nom_du_groupe");
      }

      return buildClientListGroupMessages(name, groupName);
    }

    case "invite": {
      const groupName = champ(parts, 1);
      const destination = champ(parts, 2);

      if (!groupName || !destination) {
        throw new Error("Usage : invite;nom_du_groupe;utilisateur");
      }

      return buildClientInvite(name, groupName, destination);
    }

    // Modération, réservée au créateur côté serveur.
    case "kick":
    case "ban": {
      const groupName = champ(parts, 1);
      const destination = champ(parts, 2);
      const reason = finDeLigne(parts, 3) || "aucune raison";

      if (!groupName || !destination) {
        throw new Error(`Usage : ${commande};groupe;utilisateur;raison`);
      }

      return commande === "kick"
        ? buildClientKick(name, groupName, destination, reason)
        : buildClientBan(name, groupName, destination, reason);
    }

    case "unban": {
      const groupName = champ(parts, 1);
      const destination = champ(parts, 2);

      if (!groupName || !destination) {
        throw new Error("Usage : unban;groupe;utilisateur");
      }

      return buildClientUnban(name, groupName, destination);
    }

    case "states": {
      const groupName = champ(parts, 1);

      if (!groupName) {
        throw new Error("Usage : states;nom_du_groupe");
      }

      return buildClientListGroupStates(name, groupName);
    }

    // Comptes. Le mot de passe peut contenir des points-virgules.
    case "register":
    case "login": {
      const password = finDeLigne(parts, 1);

      if (!password) {
        throw new Error(`Usage : ${commande};motdepasse`);
      }

      return {
        action: commande === "register" ? "register" : "auth",
        name,
        password,
      };
    }

    case "history":
      return buildClientHistory(50);

    default:
      throw new Error(
        "Commande inconnue. Utilisez s;destinataire;message, b;message, ls, q, cg;groupe, groups, j;groupe, members;groupe ou leave;groupe.",
      );
  }
}

module.exports = {
  parseCommand,
};
