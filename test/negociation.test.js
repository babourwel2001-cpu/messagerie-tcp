const test = require("node:test");
const assert = require("node:assert/strict");

const { createKeyExchange } = require("../src/common/crypto");

const {
  buildClientKey,
  buildServerKey,
} = require("../src/common/messages");

const {
  HANDSHAKE_ERROR,
  validateClientKey,
  validateServerKey,
} = require("../src/common/negociation");

const cases = [
  {
    label: "client-key",
    build: buildClientKey,
    validate: validateClientKey,
    nonceField: "clientNonce",
    otherNonceField: "serverNonce",
    wrongAction: "server-key",
  },
  {
    label: "server-key",
    build: buildServerKey,
    validate: validateServerKey,
    nonceField: "serverNonce",
    otherNonceField: "clientNonce",
    wrongAction: "client-key",
  },
];

for (const scenario of cases) {
  function createMessage() {
    const participant = createKeyExchange();

    const message = scenario.build(
      participant.publicKey,
      participant.nonce,
    );

    return JSON.parse(JSON.stringify(message));
  }

  function expectRejection(message) {
    assert.throws(
      () => scenario.validate(message),
      {
        name: "Error",
        message: HANDSHAKE_ERROR,
      },
    );
  }

  test(`${scenario.label} : un message valide est accepté et décodé`, () => {
    const message = createMessage();
    const result = scenario.validate(message);

    assert.ok(Buffer.isBuffer(result.publicKey));
    assert.ok(Buffer.isBuffer(result.nonce));

    assert.equal(
      result.publicKey.toString("base64"),
      message.publicKey,
    );

    assert.equal(
      result.nonce.toString("base64"),
      message[scenario.nonceField],
    );
  });

  test(`${scenario.label} : une valeur qui n'est pas un objet attendu est rejetée`, () => {
    for (const value of [null, [], "texte", 42, true]) {
      expectRejection(value);
    }
  });

  test(`${scenario.label} : chaque champ obligatoire est contrôlé`, () => {
    const fields = [
      "action",
      "curve",
      "publicKey",
      scenario.nonceField,
    ];

    for (const field of fields) {
      const message = createMessage();
      delete message[field];

      expectRejection(message);
    }
  });

  test(`${scenario.label} : un champ supplémentaire est rejeté`, () => {
    const message = createMessage();
    message.sender = "alice";

    expectRejection(message);
  });

  test(`${scenario.label} : une mauvaise action est rejetée`, () => {
    const message = createMessage();
    message.action = scenario.wrongAction;

    expectRejection(message);
  });

  test(`${scenario.label} : une autre courbe est rejetée`, () => {
    const message = createMessage();
    message.curve = "autre-courbe";

    expectRejection(message);
  });

  test(`${scenario.label} : une clé mal encodée est rejetée`, () => {
    const message = createMessage();
    message.publicKey = "!".repeat(88);

    expectRejection(message);
  });

  test(`${scenario.label} : un point invalide de bonne taille est rejeté`, () => {
    const message = createMessage();

    const invalidPoint = Buffer.alloc(65);
    invalidPoint[0] = 0x04;

    message.publicKey = invalidPoint.toString("base64");

    expectRejection(message);
  });

  test(`${scenario.label} : un nonce de mauvaise taille est rejeté`, () => {
    const message = createMessage();

    message[scenario.nonceField] = Buffer.alloc(31)
      .toString("base64");

    expectRejection(message);
  });

  test(`${scenario.label} : le nonce de l'autre direction est rejeté`, () => {
    const message = createMessage();

    message[scenario.otherNonceField] =
      message[scenario.nonceField];

    delete message[scenario.nonceField];

    expectRejection(message);
  });
}