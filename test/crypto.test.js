const test = require("node:test");
const assert = require("node:assert/strict");

const {
  PUBLIC_KEY_BYTES,
  NONCE_BYTES,
  decodePublicKey,
  decodeNonce,
  createKeyExchange,
} = require("../src/common/crypto");

test("Module ECDH : les deux participants obtiennent le même secret", () => {
  const client = createKeyExchange();
  const server = createKeyExchange();

  const clientSecret = client.computeSecret(server.publicKey);
  const serverSecret = server.computeSecret(client.publicKey);

  assert.deepStrictEqual(clientSecret, serverSecret);
});

test("Module ECDH : les données publiques ont le format attendu", () => {
  const participant = createKeyExchange();

  const publicKey = decodePublicKey(participant.publicKey);
  const nonce = decodeNonce(participant.nonce);

  assert.equal(publicKey.length, PUBLIC_KEY_BYTES);
  assert.equal(publicKey[0], 0x04);
  assert.equal(nonce.length, NONCE_BYTES);
});

test("Module ECDH : chaque participant renouvelle clé et nonce", () => {
  const first = createKeyExchange();
  const second = createKeyExchange();

  assert.notEqual(first.publicKey, second.publicKey);
  assert.notEqual(first.nonce, second.nonce);
});

test("Module ECDH : un Base64 non conforme est refusé", () => {
  const participant = createKeyExchange();

  const invalidValues = [
    null,
    42,
    "",
    "!".repeat(88),
    participant.publicKey.slice(0, -1),
    " " + participant.publicKey,
  ];

  for (const value of invalidValues) {
    assert.throws(() => participant.computeSecret(value));
  }
});

test("Module ECDH : un format de point non autorisé est refusé", () => {
  const participant = createKeyExchange();
  const invalidKey = Buffer.alloc(PUBLIC_KEY_BYTES);

  invalidKey[0] = 0x02;

  assert.throws(() => {
    participant.computeSecret(invalidKey.toString("base64"));
  });
});

test("Module ECDH : une bonne taille ne suffit pas à valider un point", () => {
  const participant = createKeyExchange();
  const invalidPoint = Buffer.alloc(PUBLIC_KEY_BYTES);

  invalidPoint[0] = 0x04;

  assert.throws(() => {
    participant.computeSecret(invalidPoint.toString("base64"));
  });
});

test("Module ECDH : un nonce de mauvaise taille est refusé", () => {
  const invalidNonce = Buffer.alloc(NONCE_BYTES - 1);

  assert.throws(() => {
    decodeNonce(invalidNonce.toString("base64"));
  });
});