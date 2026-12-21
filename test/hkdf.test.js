const test = require("node:test");
const assert = require("node:assert/strict");
const { hkdfSync } = require("node:crypto");

const {
  createKeyExchange,
  decodeNonce,
  deriverClesSession,
} = require("../src/common/crypto");

function preparerSession() {
  const client = createKeyExchange();
  const server = createKeyExchange();

  return {
    secretClient: client.computeSecret(server.publicKey),
    secretServeur: server.computeSecret(client.publicKey),
    clientNonce: decodeNonce(client.nonce),
    serverNonce: decodeNonce(server.nonce),
  };
}

function modifierPremierOctet(buffer) {
  const copie = Buffer.from(buffer);
  copie[0] ^= 1;
  return copie;
}

test("HKDF : client et serveur obtiennent les mêmes clés", () => {
  const session = preparerSession();

  const clesClient = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    session.serverNonce,
  );

  const clesServeur = deriverClesSession(
    session.secretServeur,
    session.clientNonce,
    session.serverNonce,
  );

  assert.deepStrictEqual(
    clesClient.encryptionKey,
    clesServeur.encryptionKey,
  );

  assert.deepStrictEqual(
    clesClient.macKey,
    clesServeur.macKey,
  );
});

test("HKDF : les deux clés font 32 octets et sont différentes", () => {
  const session = preparerSession();

  const cles = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    session.serverNonce,
  );

  assert.equal(cles.encryptionKey.length, 32);
  assert.equal(cles.macKey.length, 32);
  assert.notDeepStrictEqual(cles.encryptionKey, cles.macKey);

  const macAvant = Buffer.from(cles.macKey);

  cles.encryptionKey.fill(0);

  assert.deepStrictEqual(cles.macKey, macAvant);
});

test("HKDF : les mêmes entrées redonnent les mêmes clés", () => {
  const session = preparerSession();

  const premiere = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    session.serverNonce,
  );

  const seconde = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    session.serverNonce,
  );

  assert.deepStrictEqual(premiere, seconde);
});

test("HKDF : modifier le nonce client change les clés", () => {
  const session = preparerSession();

  const initiales = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    session.serverNonce,
  );

  const modifiees = deriverClesSession(
    session.secretClient,
    modifierPremierOctet(session.clientNonce),
    session.serverNonce,
  );

  assert.notDeepStrictEqual(
    initiales.encryptionKey,
    modifiees.encryptionKey,
  );

  assert.notDeepStrictEqual(initiales.macKey, modifiees.macKey);
});

test("HKDF : modifier le nonce serveur change les clés", () => {
  const session = preparerSession();

  const initiales = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    session.serverNonce,
  );

  const modifiees = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    modifierPremierOctet(session.serverNonce),
  );

  assert.notDeepStrictEqual(
    initiales.encryptionKey,
    modifiees.encryptionKey,
  );

  assert.notDeepStrictEqual(initiales.macKey, modifiees.macKey);
});

test("HKDF : inverser les nonces change les clés", () => {
  const session = preparerSession();

  const normales = deriverClesSession(
    session.secretClient,
    session.clientNonce,
    session.serverNonce,
  );

  const inversees = deriverClesSession(
    session.secretClient,
    session.serverNonce,
    session.clientNonce,
  );

  assert.notDeepStrictEqual(
    normales.encryptionKey,
    inversees.encryptionKey,
  );

  assert.notDeepStrictEqual(normales.macKey, inversees.macKey);
});

test("HKDF : la sortie respecte les paramètres exacts du sujet", () => {
  const secret = Buffer.alloc(32, 1);
  const clientNonce = Buffer.alloc(32, 2);
  const serverNonce = Buffer.alloc(32, 3);

  const cles = deriverClesSession(
    secret,
    clientNonce,
    serverNonce,
  );

  const attendu = Buffer.from(
    hkdfSync(
      "sha256",
      secret,
      Buffer.concat([clientNonce, serverNonce]),
      Buffer.from("messagerie-tcp-v1", "utf8"),
      64,
    ),
  );

  assert.deepStrictEqual(
    cles.encryptionKey,
    attendu.subarray(0, 32),
  );

  assert.deepStrictEqual(
    cles.macKey,
    attendu.subarray(32, 64),
  );

  const autreContexte = Buffer.from(
    hkdfSync(
      "sha256",
      secret,
      Buffer.concat([clientNonce, serverNonce]),
      Buffer.from("autre-protocole", "utf8"),
      64,
    ),
  );

  assert.notDeepStrictEqual(attendu, autreContexte);
});

test("HKDF : les types et tailles incorrects sont rejetés", () => {
  const valide = Buffer.alloc(32, 1);

  for (const invalide of [
    null,
    "texte",
    Buffer.alloc(0),
    Buffer.alloc(31),
    Buffer.alloc(33),
  ]) {
    assert.throws(() => {
      deriverClesSession(invalide, valide, valide);
    });

    assert.throws(() => {
      deriverClesSession(valide, invalide, valide);
    });

    assert.throws(() => {
      deriverClesSession(valide, valide, invalide);
    });
  }
});