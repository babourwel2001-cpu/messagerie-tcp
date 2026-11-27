const assert = require("node:assert/strict");
const { once } = require("node:events");

const { createServer } = require("../../src/server/server");
const { ClientTest, verifierRienOuvert } = require("./client");
const { buildClientHello } = require("../../src/common/messages");

const register = (name, password) => ({ action: "register", name, password });
const auth = (name, password) => ({ action: "auth", name, password });

describe("Clients de test sur le serveur TCP", function () {
  this.timeout(15000);

  let server;
  let port;

  beforeEach(async function () {
    server = createServer({ dbFile: ":memory:" });

    const ecoute = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ecoute;

    port = server.address().port;
  });

  afterEach(async function () {
    await server.arreter(); // ferme les connexions, le port et la base
    verifierRienOuvert(); // échoue si un client ou une minuterie de test reste ouvert
  });

  async function client(nom) {
    const c = await ClientTest.connecter({ port, nom });
    await c.negocier();

    return c;
  }

  it("accepte une connexion TCP puis la voit se terminer", async function () {
    const c = await ClientTest.connecter({ port, nom: "alice" });

    await c.fermer();

    assert.equal(c.ferme, true);
  });

  it("négocie le canal protégé avec le vrai protocole", async function () {
    const c = await client("alice");

    assert.equal(c.cles.encryptionKey.length, 32);
    assert.equal(c.cles.macKey.length, 32);

    await c.fermer();
  });

  it("refuse la présentation en clair : l'authentification est obligatoire", async function () {
    const c = await client("alice");

    const reponse = await c.demander(buildClientHello("alice"), "server-error");

    assert.equal(reponse.msg, "Authentification requise.");

    await c.fermer();
  });

  it("répond à une commande envoyée avant l'authentification sans couper la connexion", async function () {
    const c = await client("alice");

    const reponse = await c.demander({ action: "client-list-clients", sender: "alice" }, "server-error");

    assert.equal(reponse.msg, "Client non enregistré.");
    assert.equal(c.ferme, false);

    await c.fermer();
  });

  it("inscrit puis authentifie un compte", async function () {
    const c = await client("alice");

    const inscription = await c.demander(register("alice", "motdepasse-alice"), "auth-result");
    assert.deepEqual(inscription, { action: "auth-result", ok: true, code: "registered" });

    const connexion = await c.demander(auth("alice", "motdepasse-alice"), "auth-result");
    assert.deepEqual(connexion, { action: "auth-result", ok: true, code: "authenticated" });

    await c.fermer();
  });

  it("refuse un mauvais mot de passe", async function () {
    const c = await client("alice");
    await c.demander(register("alice", "motdepasse-alice"), "auth-result");

    const reponse = await c.demander(auth("alice", "pas-le-bon-mot-de-passe"), "auth-result");

    assert.deepEqual(reponse, { action: "auth-result", ok: false, code: "bad-credentials" });

    await c.fermer();
  });

  it("refuse un nom trop long dans register sans faire tomber le serveur", async function () {
    const c = await client("alice");

    const reponse = await c.demander(register("a".repeat(40), "motdepasse-long"), "auth-result");

    assert.deepEqual(reponse, { action: "auth-result", ok: false, code: "invalid-name" });
    assert.equal(c.ferme, false);

    await c.fermer();
  });

  it("annonce un délai dépassé avec un message utile", async function () {
    const c = await client("alice");

    await assert.rejects(
      c.attendre("server-clients", { delai: 150 }),
      /alice : attente de « server-clients » — aucune réponse en 150 ms/,
    );

    await c.fermer();
  });

  it("reste utilisable après une coupure brutale d'un client", async function () {
    const brutal = await client("brutal");
    await brutal.couper();

    const suivant = await client("bob");
    const reponse = await suivant.demander(register("bob", "motdepasse-bob"), "auth-result");

    assert.equal(reponse.ok, true);

    await suivant.fermer();
  });

  it("arreter() ferme les connexions encore ouvertes", async function () {
    const c = await client("alice");

    await server.arreter();
    await c.attendreFermeture();

    assert.equal(c.ferme, true);
  });
});
