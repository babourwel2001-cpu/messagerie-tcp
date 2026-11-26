const assert = require("node:assert/strict");
const sinon = require("sinon");
const {
  createKeyExchange,
  deriverClesSession,
  creerEnveloppe,
  ouvrirEnveloppe,
  creerSequence,
} = require("../src/common/crypto");


function creerClesPartagees() {
  const client = createKeyExchange();
  const serveur = createKeyExchange();

  const secretClient = client.computeSecret(serveur.publicKey);
  const secretServeur = serveur.computeSecret(client.publicKey);

  const clientNonce = Buffer.from(client.nonce, "base64");
  const serverNonce = Buffer.from(serveur.nonce, "base64");

  return {
    secretClient,
    secretServeur,
    clesClient: deriverClesSession(secretClient, clientNonce, serverNonce),
    clesServeur: deriverClesSession(secretServeur, clientNonce, serverNonce),
  };
}


function modifierBase64(valeur) {
  const octets = Buffer.from(valeur, "base64");
  octets[0] ^= 1;
  return octets.toString("base64");
}


// Reproduit l'ordre de réception : HMAC, séquence, puis commande.
function recevoir({ enveloppe, cles, sequence, traiter }) {
  const message = ouvrirEnveloppe(cles, enveloppe);
  sequence.verifier(enveloppe.sequence);
  return traiter(JSON.parse(message));
}


describe("Garanties du canal protégé", () => {
  const requete = {
    sender: "alice",
    dest: "david",
    msg: "hello world",
    action: "client-send",
  };

  let cles;
  let sequence;
  let traiter;
  let historique;

  beforeEach(() => {
    cles = creerClesPartagees().clesServeur;
    sequence = creerSequence();
    historique = [];
    traiter = sinon.fake((commande) => historique.push(commande));
  });

  it("calcule le même secret ECDH des deux côtés", () => {
    const { secretClient, secretServeur } = creerClesPartagees();

    assert.equal(secretClient.equals(secretServeur), true);
  });

  it("dérive les mêmes clés HKDF des deux côtés", () => {
    const { clesClient, clesServeur } = creerClesPartagees();

    assert.equal(
      clesClient.encryptionKey.equals(clesServeur.encryptionKey),
      true,
    );
    assert.equal(clesClient.macKey.equals(clesServeur.macKey), true);
    assert.equal(
      clesClient.encryptionKey.equals(clesClient.macKey),
      false,
    );
  });

  it("protège puis ouvre une requête client-send", () => {
    const enveloppe = creerEnveloppe(
      cles,
      "alice",
      "serveur",
      1,
      JSON.stringify(requete),
    );

    recevoir({ enveloppe, cles, sequence, traiter });

    assert.equal(traiter.callCount, 1);
    assert.deepEqual(traiter.firstCall.args[0], requete);
  });

  it("utilise un nouvel IV à chaque protection du même message", () => {
    const message = JSON.stringify(requete);

    const premiere = creerEnveloppe(cles, "alice", "serveur", 1, message);
    const deuxieme = creerEnveloppe(cles, "alice", "serveur", 2, message);

    assert.notEqual(premiere.iv, deuxieme.iv);
    assert.notEqual(premiere.ciphertext, deuxieme.ciphertext);
  });

  for (const champ of ["iv", "ciphertext", "mac"]) {
    it(`refuse une enveloppe dont le champ ${champ} est modifié`, () => {
      const enveloppe = creerEnveloppe(
        cles,
        "alice",
        "serveur",
        1,
        JSON.stringify(requete),
      );
      enveloppe[champ] = modifierBase64(enveloppe[champ]);

      assert.throws(
        () => recevoir({ enveloppe, cles, sequence, traiter }),
        /HMAC invalide/,
      );
      assert.equal(traiter.callCount, 0);
      assert.deepEqual(historique, []);
    });
  }

  it("refuse une enveloppe dont la séquence est modifiée", () => {
    const enveloppe = creerEnveloppe(
      cles,
      "alice",
      "serveur",
      1,
      JSON.stringify(requete),
    );
    enveloppe.sequence = 2;

    assert.throws(
      () => recevoir({ enveloppe, cles, sequence, traiter }),
      /HMAC invalide/,
    );
    assert.equal(traiter.callCount, 0);
    assert.deepEqual(historique, []);
  });

  it("refuse le rejeu d'une enveloppe déjà acceptée", () => {
    const enveloppe = creerEnveloppe(
      cles,
      "alice",
      "serveur",
      1,
      JSON.stringify(requete),
    );

    recevoir({ enveloppe, cles, sequence, traiter });

    assert.throws(
      () => recevoir({ enveloppe, cles, sequence, traiter }),
      /Séquence invalide/,
    );
    assert.equal(traiter.callCount, 1);
    assert.equal(historique.length, 1);
  });
});