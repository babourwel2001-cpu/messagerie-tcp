const assert = require("node:assert/strict");
const { once } = require("node:events");

const { createServer } = require("../../src/server/server");
const { parseCommand } = require("../../src/client/commands");
const { ClientTest, verifierRienOuvert } = require("./client");

const OBSERVATION_MS = 200;

describe("Scénario à trois clients", function () {
  this.timeout(15000);

  let server;
  let alice;
  let david;
  let vincent;

  function commande(client, ligne) {
    client.envoyer(parseCommand(ligne, client.nom));
  }

  async function barriere(client) {
    commande(client, "ls");

    return client.attendre("server-clients");
  }

  const reçus = (client, action) => client.recus.filter((m) => m.action === action);

  beforeEach(async function () {
    server = createServer({ dbFile: ":memory:" });

    const ecoute = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ecoute;

    const port = server.address().port;

    alice = await (await ClientTest.connecter({ port, nom: "alice" })).ouvrirSession();
    david = await (await ClientTest.connecter({ port, nom: "david" })).ouvrirSession();
    vincent = await (await ClientTest.connecter({ port, nom: "vincent" })).ouvrirSession();
  });

  afterEach(async function () {
    await Promise.all([alice, david, vincent].map((client) => client?.fermer()));
    await server.arreter();
    verifierRienOuvert();
  });

  it("liste correcte des clients vue par chacun, triée par nom", async function () {
    for (const client of [alice, david, vincent]) {
      commande(client, "ls");

      const reponse = await client.attendre("server-clients");

      assert.deepEqual(reponse.clients, ["alice", "david", "vincent"], `liste vue par ${client.nom}`);
    }
  });

  it("message privé : David le reçoit, Vincent et Alice non", async function () {
    commande(alice, "s;david;hello world");

    const recu = await david.attendre("server-message");

    assert.deepEqual(recu, { action: "server-message", sender: "alice", msg: "hello world" });

    await barriere(vincent);
    await barriere(alice);

    assert.deepEqual(reçus(vincent, "server-message"), [], "Vincent a reçu un message privé");
    assert.deepEqual(reçus(alice, "server-message"), [], "Alice a reçu un accusé inattendu");
    assert.deepEqual(await vincent.observer(OBSERVATION_MS, (m) => m.action === "server-message"), []);
    assert.deepEqual(await david.observer(0, (m) => m.action === "server-message"), [], "David l'a reçu deux fois");
  });

  it("message privé : le champ sender envoyé par le client est ignoré", async function () {
    alice.envoyer({ action: "client-send", sender: "vincent", dest: "david", msg: "usurpation" });

    const recu = await david.attendre("server-message");

    assert.equal(recu.sender, "alice");
  });

  it("message privé vers un inconnu : erreur, la connexion reste ouverte", async function () {
    commande(alice, "s;personne;bonjour");

    const erreur = await alice.attendre("server-error");

    assert.equal(erreur.msg, "Utilisateur personne introuvable.");
    assert.equal(alice.ferme, false);

    await barriere(david);
    await barriere(vincent);
    assert.deepEqual(reçus(david, "server-message"), []);
    assert.deepEqual(reçus(vincent, "server-message"), []);
  });

  it("diffusion : chaque client connecté, Alice comprise, reçoit le message une seule fois", async function () {
    commande(alice, "b;hello world");

    for (const client of [alice, david, vincent]) {
      const recu = await client.attendre("server-broadcast");

      assert.deepEqual(recu, { action: "server-broadcast", sender: "alice", msg: "hello world" });
    }

    for (const client of [alice, david, vincent]) {
      await barriere(client);
      assert.deepEqual(reçus(client, "server-broadcast"), [], `${client.nom} a reçu la diffusion deux fois`);
    }
  });
});
