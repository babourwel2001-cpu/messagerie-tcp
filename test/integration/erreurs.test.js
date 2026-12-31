const assert = require("node:assert/strict");
const net = require("node:net");
const { once } = require("node:events");
const sinon = require("sinon");

const bcrypt = require("bcrypt");
const database = require("../../src/server/database");
const { ClientTest, verifierRienOuvert } = require("./client");
const { lancerServeur, ouvrirClients, reconnecter, commande, barriere, recus, sonder } = require("./lancer");

describe("Pannes et délais contrôlés avec Sinon", function () {
  this.timeout(20000);

  let server;
  let port;

  beforeEach(async function () {
    ({ server, port } = await lancerServeur());
  });

  afterEach(async function () {
    sinon.restore(); // rend la vraie base et les vraies minuteries, même si un test a échoué
    await server.arreter();
    verifierRienOuvert();
  });

  describe("base indisponible", function () {
    it("auth : réponse d'erreur générique, aucune session créée, la connexion reste ouverte", async function () {
      sinon.stub(database, "findUserByName").rejects(new Error("Base indisponible"));

      const client = await ClientTest.connecter({ port, nom: "alice" });
      await client.negocier();

      const reponse = await client.demander({ action: "auth", name: "alice", password: "motdepasse-alice" }, "auth-result");

      // Code générique : aucun détail interne n'est révélé au client.
      assert.deepEqual(reponse, { action: "auth-result", ok: false, code: "server-error" });
      assert.equal(client.ferme, false);

      // Session inchangée : toujours pas authentifié.
      client.envoyer({ action: "client-list-clients" });
      assert.equal((await client.attendre("server-error")).msg, "Client non enregistré.");

      await client.fermer();
    });

    it("register : réponse d'erreur, aucun compte créé ; une fois la base rétablie, l'inscription réussit", async function () {
      const faux = sinon.stub(database, "createUser").rejects(new Error("Base indisponible"));

      const client = await ClientTest.connecter({ port, nom: "alice" });
      await client.negocier();

      const echec = await client.demander({ action: "register", name: "alice", password: "motdepasse-alice" }, "auth-result");
      assert.deepEqual(echec, { action: "auth-result", ok: false, code: "server-error" });
      assert.equal(faux.callCount, 1);

      faux.restore();

      const succes = await client.demander({ action: "register", name: "alice", password: "motdepasse-alice" }, "auth-result");
      assert.deepEqual(succes, { action: "auth-result", ok: true, code: "registered" });

      await client.fermer();
    });

    it("échec d'enregistrement d'un message : il est livré, la session continue, rien n'est ajouté à l'historique", async function () {
      const { alice, david } = await ouvrirClients(port, ["alice", "david"]);
      const faux = sinon.stub(database, "addMessage").rejects(new Error("Base indisponible"));

      commande(alice, "s;david;hello world");
      assert.equal((await david.attendre("server-message")).msg, "hello world");

      await sonder(alice, "ls", "server-clients", () => faux.callCount === 1);
      assert.equal(alice.ferme, false);
      assert.equal(david.ferme, false);

      faux.restore();

      commande(alice, "history");
      assert.deepEqual((await alice.attendre("server-history")).items, []);

      await Promise.all([alice.fermer(), david.fermer()]);
    });

    it("history : réponse d'erreur prévue, la session reste ouverte et authentifiée", async function () {
      const { alice } = await ouvrirClients(port, ["alice"]);
      sinon.stub(database, "listMessages").rejects(new Error("Base indisponible"));

      commande(alice, "history");
      const erreur = await alice.attendre("server-error");

      assert.equal(erreur.msg, "Historique indisponible.");
      assert.equal(alice.ferme, false);

      assert.deepEqual((await barriere(alice)).clients, ["alice"]);

      await alice.fermer();
    });
  });

  describe("échec du hachage bcrypt", function () {
    it("register : hachage en échec, erreur générique, aucun compte, puis réussite une fois rétabli", async function () {
      const faux = sinon.stub(bcrypt, "hash").rejects(new Error("bcrypt indisponible"));

      const client = await ClientTest.connecter({ port, nom: "alice" });
      await client.negocier();

      const echec = await client.demander({ action: "register", name: "alice", password: "motdepasse-alice" }, "auth-result");
      assert.deepEqual(echec, { action: "auth-result", ok: false, code: "server-error" });
      assert.equal(faux.callCount, 1);
      assert.equal(client.ferme, false);

      faux.restore();

      // Aucun compte n'a été créé pendant la panne : l'inscription réussit.
      const succes = await client.demander({ action: "register", name: "alice", password: "motdepasse-alice" }, "auth-result");
      assert.deepEqual(succes, { action: "auth-result", ok: true, code: "registered" });

      await client.fermer();
    });

    it("auth : vérification en échec, erreur générique, aucune session, puis connexion réussie", async function () {
      const { alice } = await ouvrirClients(port, ["alice"]);
      await alice.fermer();

      const faux = sinon.stub(bcrypt, "compare").rejects(new Error("bcrypt indisponible"));

      const client = await ClientTest.connecter({ port, nom: "alice" });
      await client.negocier();

      const echec = await client.demander({ action: "auth", name: "alice", password: "motdepasse-alice" }, "auth-result");
      assert.deepEqual(echec, { action: "auth-result", ok: false, code: "server-error" });
      assert.equal(client.ferme, false);

      // Session inchangée : toujours pas authentifié.
      client.envoyer({ action: "client-list-clients" });
      assert.equal((await client.attendre("server-error")).msg, "Client non enregistré.");

      faux.restore();

      const succes = await client.demander({ action: "auth", name: "alice", password: "motdepasse-alice" }, "auth-result");
      assert.deepEqual(succes, { action: "auth-result", ok: true, code: "authenticated" });

      await client.fermer();
    });
  });

  describe("délai de négociation (fausse horloge)", function () {
    it("une connexion silencieuse est fermée après 10 s simulées, pas avant", async function () {
      const horloge = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      try {
        const connexion = once(server, "connection");
        const socket = net.connect(port, "127.0.0.1");
        const fermeture = once(socket, "close");
        await connexion; // le serveur a pris la connexion et programmé son délai

        horloge.tick(9_999);
        assert.equal(socket.destroyed, false, "fermée trop tôt");

        horloge.tick(1);
        await fermeture; // fermeture réelle, observée sans attendre 10 secondes
        assert.equal(socket.destroyed, true);
      } finally {
        horloge.restore();
      }
    });

    it("après une négociation réussie, le délai est annulé : la connexion survit à 20 s simulées", async function () {
      const horloge = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let client;

      try {
        client = await ClientTest.connecter({ port, nom: "alice" });
        await client.negocier();

        horloge.tick(20_000);

        const reponse = await client.demander({ action: "client-list-clients" }, "server-error");
        assert.equal(reponse.msg, "Client non enregistré.");
        assert.equal(client.ferme, false);

        await client.fermer();
      } finally {
        horloge.restore();
        client?.socket.destroy();
      }
    });
  });
});
