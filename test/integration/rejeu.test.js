// Enveloppes rejouées ou modifiées : refus AVANT exécution, rien n'est répété ni enregistré.
const assert = require("node:assert/strict");

const { verifierRienOuvert } = require("./client");
const { lancerServeur, ouvrirClients, reconnecter, commande, barriere, recus, sonder } = require("./lancer");
const { parseCommand } = require("../../src/client/commands");

describe("Rejeu et modification d'enveloppes", function () {
  this.timeout(20000);

  let server;
  let port;
  let alice;
  let david;

  beforeEach(async function () {
    ({ server, port } = await lancerServeur());
    ({ alice, david } = await ouvrirClients(port, ["alice", "david"]));
  });

  afterEach(async function () {
    await Promise.all([alice, david].map((c) => c?.fermer()));
    await server.arreter();
    verifierRienOuvert();
  });

  // Modifie un caractère d'une valeur base64 sans changer sa longueur.
  const alterer = (valeur) => (valeur[0] === "A" ? "B" : "A") + valeur.slice(1);

  // Attend que le serveur ait retiré Alice de la liste (sa session est effacée).
  const attendreDepartAlice = () => sonder(david, "ls", "server-clients", (r) => !r.clients.includes("alice"));

  async function historiqueAlice(client) {
    commande(client, "history");

    return (await client.attendre("server-history")).items.map((i) => i.msg);
  }

  it("une enveloppe rejouée est refusée : le message n'est ni livré ni enregistré une seconde fois", async function () {
    const enveloppe = alice.preparer(parseCommand("s;david;hello world", "alice"));

    alice.ecrireEnveloppe(enveloppe);
    assert.equal((await david.attendre("server-message")).msg, "hello world");

    // Même enveloppe, même séquence : rejeu.
    alice.ecrireEnveloppe(enveloppe);
    await alice.attendreFermeture();

    await barriere(david);
    assert.deepEqual(recus(david, "server-message"), [], "David a reçu le message une seconde fois");
    assert.deepEqual(await david.observer(150, (m) => m.action === "server-message"), []);

    await attendreDepartAlice();
    alice = await reconnecter(port, "alice");

    // L'historique contient le message une seule fois.
    const items = await sonder(alice, "history", "server-history", (r) => r.items.length >= 1);
    assert.deepEqual(items.items.map((i) => i.msg), ["hello world"]);
  });

  for (const champ of ["iv", "ciphertext", "mac", "sequence", "sender", "recipient"]) {
    it(`une enveloppe dont « ${champ} » est modifié est refusée avant exécution`, async function () {
      const enveloppe = alice.preparer(parseCommand("s;david;message pirate", "alice"));

      if (champ === "sequence") {
        enveloppe.sequence += 7;
      } else if (champ === "sender") {
        enveloppe.sender = "david";
      } else if (champ === "recipient") {
        enveloppe.recipient = "vincent";
      } else {
        enveloppe[champ] = alterer(enveloppe[champ]);
      }

      alice.ecrireEnveloppe(enveloppe);
      await alice.attendreFermeture();

      await barriere(david);
      assert.deepEqual(recus(david, "server-message"), [], "le message modifié a été livré");

      // Aucun enregistrement : après une session neuve, l'historique d'Alice est vide.
      await attendreDepartAlice();
      alice = await reconnecter(port, "alice");

      alice.envoyer(parseCommand("s;david;sentinelle", "alice"));
      assert.equal((await david.attendre("server-message")).msg, "sentinelle");

      const items = await sonder(alice, "history", "server-history", (r) => r.items.length >= 1);
      assert.deepEqual(items.items.map((i) => i.msg), ["sentinelle"], "le message modifié a été enregistré");
    });
  }

  it("une enveloppe en clair (JSON sans chiffrement) est refusée", async function () {
    alice.socket.write(`${JSON.stringify(parseCommand("s;david;en clair", "alice"))}\n`);
    await alice.attendreFermeture();

    await barriere(david);
    assert.deepEqual(recus(david, "server-message"), []);
  });
});
