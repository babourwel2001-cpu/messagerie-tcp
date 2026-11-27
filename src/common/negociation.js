const { ACTIONS } = require("./protocol");
const {
  CURVE,
  decodePublicKey,
  decodeNonce,
} = require("./crypto");

// Un message de négociation est un objet JSON simple dont les champs sont en fait exactement ceux du contrat.
function verifierForme(message, action, champNonce) {
  if (
    typeof message !== "object" ||
    message === null ||
    Array.isArray(message)
  ) {
    throw new Error("Message de négociation invalide.");
  }

  if (message.action !== action) {
    throw new Error(`Action de négociation inattendue : ${action} attendu.`);
  }

  if (message.curve !== CURVE) {
    throw new Error("Courbe non prise en charge.");
  }

  const attendus = ["action", "curve", "publicKey", champNonce];
  const recus = Object.keys(message);

  if (
    recus.length !== attendus.length ||
    !attendus.every((champ) => recus.includes(champ))
  ) {
    throw new Error("Champs de négociation invalides.");
  }
}

// Message client vers serveur
function validateClientKey(message) {
  verifierForme(message, ACTIONS.CLIENT_KEY, "clientNonce");

  return {
    publicKey: decodePublicKey(message.publicKey),
    nonce: decodeNonce(message.clientNonce),
  };
}

// Message serveur vers client
function validateServerKey(message) {
  verifierForme(message, ACTIONS.SERVER_KEY, "serverNonce");

  return {
    publicKey: decodePublicKey(message.publicKey),
    nonce: decodeNonce(message.serverNonce),
  };
}

module.exports = {
  validateClientKey,
  validateServerKey,
};
