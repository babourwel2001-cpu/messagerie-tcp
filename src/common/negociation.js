
const { ECDH } = require("node:crypto");

const { ACTIONS } = require("./protocol");

const {
  CURVE,
  decodePublicKey,
  decodeNonce,
} = require("./crypto");

const HANDSHAKE_ERROR = "Message de négociation invalide.";

function rejectHandshake() {
  throw new Error(HANDSHAKE_ERROR);
}

function validateKeyMessage(message, expectedAction, nonceField) {
  if (
    message === null ||
    typeof message !== "object" ||
    Array.isArray(message)
  ) {
    rejectHandshake();
  }

  const expectedFields = [
    "action",
    "curve",
    "publicKey",
    nonceField,
  ];

  const receivedFields = Object.keys(message);

  const hasExpectedFields = expectedFields.every((field) =>
    Object.prototype.hasOwnProperty.call(message, field),
  );

  if (
    receivedFields.length !== expectedFields.length ||
    !hasExpectedFields
  ) {
    rejectHandshake();
  }

  if (
    message.action !== expectedAction ||
    message.curve !== CURVE
  ) {
    rejectHandshake();
  }

  try {
    const publicKey = decodePublicKey(message.publicKey);
    const nonce = decodeNonce(message[nonceField]);

    ECDH.convertKey(
      publicKey,
      CURVE,
      undefined,
      undefined,
      "uncompressed",
    );

    return {
      publicKey,
      nonce,
    };
  } catch {
    rejectHandshake();
  }
}

function validateClientKey(message) {
  return validateKeyMessage(
    message,
    ACTIONS.CLIENT_KEY,
    "clientNonce",
  );
}

function validateServerKey(message) {
  return validateKeyMessage(
    message,
    ACTIONS.SERVER_KEY,
    "serverNonce",
  );
}

module.exports = {
  HANDSHAKE_ERROR,
  validateClientKey,
  validateServerKey,
};