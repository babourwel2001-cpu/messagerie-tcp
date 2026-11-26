const assert = require("node:assert/strict");
const fc = require("fast-check");
const {
  encoderEnveloppe,
  extraireEnveloppes,
} = require("../src/common/crypto");


function creerEnveloppe(sequence, ciphertext = "AAAAAAAAAAAAAAAAAAAAAA==") {
  return {
    version: 1,
    sender: "alice",
    recipient: "bob",
    sequence,
    iv: "AAAAAAAAAAAAAAAAAAAAAA==",
    ciphertext,
    mac: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  };
}


function creerRecepteur() {
  let reste = Buffer.alloc(0);

  return {
    push(morceau) {
      const resultat = extraireEnveloppes(
        Buffer.concat([reste, morceau]),
      );
      reste = resultat.reste;
      return resultat.enveloppes;
    },
    get reste() {
      return reste;
    },
  };
}


function decouper(buffer, tailles) {
  const morceaux = [];
  let debut = 0;

  for (const taille of tailles) {
    if (debut >= buffer.length) break;
    const fin = Math.min(debut + taille, buffer.length);
    morceaux.push(buffer.subarray(debut, fin));
    debut = fin;
  }

  if (debut < buffer.length) {
    morceaux.push(buffer.subarray(debut));
  }

  return morceaux;
}


const generateurEnveloppe = fc
  .tuple(
    fc.integer({ min: 1, max: 100000 }),
    fc.integer({ min: 1, max: 4 }).chain((blocs) =>
      fc.uint8Array({
        minLength: blocs * 16,
        maxLength: blocs * 16,
      }),
    ),
  )
  .map(([sequence, octets]) =>
    creerEnveloppe(sequence, Buffer.from(octets).toString("base64")),
  );


describe("Reconstitution des enveloppes TCP", () => {
  it("restitue une enveloppe reçue entière", () => {
    const enveloppe = creerEnveloppe(1);
    const recepteur = creerRecepteur();

    const obtenu = recepteur.push(encoderEnveloppe(enveloppe));

    assert.deepEqual(obtenu, [enveloppe]);
    assert.equal(recepteur.reste.length, 0);
  });


  it("attend la fin d'une enveloppe coupée après deux octets", () => {
    const enveloppe = creerEnveloppe(1);
    const octets = encoderEnveloppe(enveloppe);
    const recepteur = creerRecepteur();

    const premier = recepteur.push(octets.subarray(0, 2));
    const suite = recepteur.push(octets.subarray(2));

    assert.deepEqual(premier, []);
    assert.deepEqual(suite, [enveloppe]);
    assert.equal(recepteur.reste.length, 0);
  });


  it("restitue deux enveloppes reçues ensemble dans l'ordre", () => {
    const premiere = creerEnveloppe(1);
    const deuxieme = creerEnveloppe(2);
    const recepteur = creerRecepteur();

    const obtenu = recepteur.push(
      Buffer.concat([
        encoderEnveloppe(premiere),
        encoderEnveloppe(deuxieme),
      ]),
    );

    assert.deepEqual(obtenu, [premiere, deuxieme]);
  });


  it("reconstitue une enveloppe reçue octet par octet", () => {
    const enveloppe = creerEnveloppe(1);
    const recepteur = creerRecepteur();
    const obtenu = [];

    for (const octet of encoderEnveloppe(enveloppe)) {
      obtenu.push(...recepteur.push(Buffer.from([octet])));
    }

    assert.deepEqual(obtenu, [enveloppe]);
  });


  it("conserve un message incomplet à la fin de la connexion", () => {
    const octets = encoderEnveloppe(creerEnveloppe(1));
    const incomplet = octets.subarray(0, octets.length - 1);
    const recepteur = creerRecepteur();

    const obtenu = recepteur.push(incomplet);

    assert.deepEqual(obtenu, []);
    assert.equal(recepteur.reste.length, incomplet.length);
  });


  it("ne perd, ne modifie et ne réordonne aucune enveloppe", () => {
    fc.assert(
      fc.property(
        fc.array(generateurEnveloppe, { minLength: 1, maxLength: 5 }),
        fc.array(fc.integer({ min: 1, max: 32 }), {
          minLength: 1,
          maxLength: 40,
        }),
        (enveloppes, tailles) => {
          const octets = Buffer.concat(
            enveloppes.map((enveloppe) => encoderEnveloppe(enveloppe)),
          );
          const recepteur = creerRecepteur();

          const obtenu = decouper(octets, tailles).flatMap((morceau) =>
            recepteur.push(morceau),
          );

          assert.deepEqual(obtenu, enveloppes);
          assert.equal(recepteur.reste.length, 0);
        },
      ),
    );
  });
});