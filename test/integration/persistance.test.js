const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ClientTest, verifierRienOuvert } = require("./client");
const { lancerServeur, ouvrirClients, reconnecter, commande, sonder } = require("./lancer");

describe("Persistance des comptes et de l'historique", function () {
  this.timeout(20000);

  let dossier;
  let dbFile;

  beforeEach(function () {
    dossier = fs.mkdtempSync(path.join(os.tmpdir(), "messagerie-persistance-"));
    dbFile = path.join(dossier, "chat.db");
  });

  afterEach(function () {
    verifierRienOuvert();
    fs.rmSync(dossier, { recursive: true, force: true });
  });

  async function historique(client, n) {
    const reponse = await sonder(client, "history", "server-history", (r) => r.items.length >= n);

    return reponse.items.map(({ kind, sender, msg }) => ({ kind, sender, msg }));
  }

  it("après redémarrage : comptes conservés, historique rattaché au bon compte", async function () {
    let lancement = await lancerServeur({ dbFile });
    let { alice, david } = await ouvrirClients(lancement.port, ["alice", "david"]);

    commande(alice, "s;david;hello world");
    await david.attendre("server-message");
    commande(alice, "b;bonjour tous");
    await alice.attendre("server-broadcast");

    assert.deepEqual(await historique(alice, 2), [
      { kind: "private", sender: "alice", msg: "hello world" },
      { kind: "broadcast", sender: "alice", msg: "bonjour tous" },
    ]);

    // David n'a envoyé aucun message : son historique est vide.
    commande(david, "history");
    assert.deepEqual((await david.attendre("server-history")).items, []);

    await Promise.all([alice.fermer(), david.fermer()]);
    await lancement.server.arreter();

    // --- Redémarrage sur la même base : plus besoin de register ---
    lancement = await lancerServeur({ dbFile });
    alice = await reconnecter(lancement.port, "alice");

    assert.deepEqual(await historique(alice, 2), [
      { kind: "private", sender: "alice", msg: "hello world" },
      { kind: "broadcast", sender: "alice", msg: "bonjour tous" },
    ]);

    david = await reconnecter(lancement.port, "david");
    commande(david, "history");
    assert.deepEqual((await david.attendre("server-history")).items, [], "l'historique d'Alice ne doit pas apparaître chez David");

    // Les comptes existent toujours : une nouvelle inscription du même nom est refusée.
    const intrus = await (await ClientTest.connecter({ port: lancement.port, nom: "alice" })).negocier();
    const doublon = await intrus.demander({ action: "register", name: "alice", password: "autre-motdepasse" }, "auth-result");
    assert.deepEqual(doublon, { action: "auth-result", ok: false, code: "name-taken" });

    // Et un mauvais mot de passe reste refusé.
    const mauvais = await intrus.demander({ action: "auth", name: "alice", password: "pas-le-bon" }, "auth-result");
    assert.equal(mauvais.ok, false);
    await intrus.fermer();

    await Promise.all([alice.fermer(), david.fermer()]);
    await lancement.server.arreter();
  });

  it("l'historique d'un compte ne dépend pas du nom envoyé dans la requête", async function () {
    const lancement = await lancerServeur({ dbFile });
    const { alice, david } = await ouvrirClients(lancement.port, ["alice", "david"]);

    commande(alice, "b;message d'Alice");
    await alice.attendre("server-broadcast");
    await david.attendre("server-broadcast");
    await historique(alice, 1);

    // David demande l'historique en se faisant passer pour Alice : il obtient le sien (vide).
    david.envoyer({ action: "history", sender: "alice", name: "alice", user: "alice", userId: 1, limit: 50 });
    assert.deepEqual((await david.attendre("server-history")).items, []);

    await Promise.all([alice.fermer(), david.fermer()]);
    await lancement.server.arreter();
  });
});
