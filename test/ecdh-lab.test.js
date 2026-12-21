const test = require("node:test");
const assert = require("node:assert/strict");
const { createECDH } = require("node:crypto");

function createParticipant() {
  const ecdh = createECDH("prime256v1");

  ecdh.generateKeys();

  return ecdh;
}

test("ECDH : le client et le serveur obtiennent le même secret", () => {
  const client = createParticipant();
  const server = createParticipant();

  const clientPublicKey = client.getPublicKey();
  const serverPublicKey = server.getPublicKey();

  const clientSecret = client.computeSecret(serverPublicKey);
  const serverSecret = server.computeSecret(clientPublicKey);

  assert.deepStrictEqual(clientSecret, serverSecret);
});

test("ECDH : deux sessions indépendantes ont des secrets différents", () => {
  const firstClient = createParticipant();
  const firstServer = createParticipant();

  const secondClient = createParticipant();
  const secondServer = createParticipant();

  const firstSecret = firstClient.computeSecret(
    firstServer.getPublicKey(),
  );

  const secondSecret = secondClient.computeSecret(
    secondServer.getPublicKey(),
  );

  assert.notDeepStrictEqual(firstSecret, secondSecret);
});

test("ECDH : un point invalide est rejeté", () => {
  const participant = createParticipant();

  const invalidPublicKey = Buffer.alloc(65);
  invalidPublicKey[0] = 0x04;

  assert.throws(() => {
    participant.computeSecret(invalidPublicKey);
  });
});