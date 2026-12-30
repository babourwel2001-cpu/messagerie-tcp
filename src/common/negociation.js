// Validation stricte des messages de négociation du canal.
//
// Rôle de ce fichier : vérifier, avant tout calcul, le premier
// message de chaque côté, clé publique ECDH et nonce. Ces
// messages partent en clair, donc tout ce qui y arrive est
// considéré comme hostile jusqu'à preuve du contraire.
//
// Règles : objet simple, exactement les champs attendus, ni plus
// ni moins, bonne action, bonne courbe, clé publique au format
// exact et point valide sur la courbe, nonce à la taille exacte.
// Tout écart donne la même erreur générique, sans détail utile
// à un attaquant.

const { ECDH } = require("node:crypto");

const { ACTIONS } = require("./protocol");
const { CURVE, decodePublicKey, decodeNonce } = require("./crypto");

const HANDSHAKE_ERROR = "Message de négociation invalide.";

function rejectHandshake() {
  throw new Error(HANDSHAKE_ERROR);
}

// Valide un message de clé, côté client ou côté serveur.
// Seuls l'action attendue et le nom du champ nonce changent.
function validateKeyMessage(message, expectedAction, nonceField) {
  if (
    message === null ||
    typeof message !== "object" ||
    Array.isArray(message)
  ) {
    rejectHandshake();
  }

  const expectedFields = ["action", "curve", "publicKey", nonceField];
  const receivedFields = Object.keys(message);

  const hasExpectedFields = expectedFields.every((field) =>
    Object.prototype.hasOwnProperty.call(message, field),
  );

  if (receivedFields.length !== expectedFields.length || !hasExpectedFields) {
    rejectHandshake();
  }

  if (message.action !== expectedAction || message.curve !== CURVE) {
    rejectHandshake();
  }

  try {
    const publicKey = decodePublicKey(message.publicKey);
    const nonce = decodeNonce(message[nonceField]);

    // Vérifie que le point est bien sur la courbe, pas seulement
    // au bon format : une clé hors courbe est refusée ici.
    ECDH.convertKey(publicKey, CURVE, undefined, undefined, "uncompressed");

    return { publicKey, nonce };
  } catch {
    rejectHandshake();
  }
}

function validateClientKey(message) {
  return validateKeyMessage(message, ACTIONS.CLIENT_KEY, "clientNonce");
}

function validateServerKey(message) {
  return validateKeyMessage(message, ACTIONS.SERVER_KEY, "serverNonce");
}

module.exports = {
  HANDSHAKE_ERROR,
  validateClientKey,
  validateServerKey,
};
