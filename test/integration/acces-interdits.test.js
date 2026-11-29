const assert = require("node:assert/strict");

const { ClientTest, verifierRienOuvert } = require("./client");
const { lancerServeur, ouvrirClients, commande, barriere, recus } = require("./lancer");

describe("Accès interdits", function () {
  this.timeout(15000);

  let server;
  let port;
  let alice;
  let david;
  let vincent;

  beforeEach(async function () {
    ({ server, port } = await lancerServeur());
    ({ alice, david, vincent } = await ouvrirClients(port));
  });

  afterEach(async function () {
    await Promise.all([alice, david, vincent].map((c) => c?.fermer()));
    await server.arreter();
    verifierRienOuvert();
  });

  const consulter = async (client, ligne, action) => {
    commande(client, ligne);

    return client.attendre(action);
  };

  describe("avant l'authentification", function () {
    // Toutes les actions du protocole, avec le nom d'Alice dans la requête.
    const requetes = [
      { action: "client-send", sender: "alice", dest: "david", msg: "x" },
      { action: "client-broadcast", sender: "alice", msg: "x" },
      { action: "client-list-clients", sender: "alice" },
      { action: "client-quit", sender: "alice" },
      { action: "cgroupe", sender: "alice", group: "pirate" },
      { action: "groups", name: "alice" },
      { action: "join", sender: "alice", group: "wob" },
      { action: "members", sender: "alice", group: "wob" },
      { action: "leave", sender: "alice", group: "wob" },
      { action: "gbroadcast", sender: "alice", group: "wob", msg: "intrus" },
      { action: "msgs", sender: "alice", group: "wob" },
      { action: "invite", sender: "alice", group: "wob", dest: "vincent" },
      { action: "kick", sender: "alice", group: "wob", dest: "david", reason: "x" },
      { action: "ban", sender: "alice", group: "wob", dest: "david", reason: "x" },
      { action: "unban", sender: "alice", group: "wob", dest: "david" },
      { action: "states", sender: "alice", group: "wob" },
      { action: "history" },
      { action: "action-inconnue" },
    ];

    it("chaque action est refusée sans couper la connexion et sans rien modifier", async function () {
      commande(alice, "cg;wob");
      await alice.attendre("server-group-created");
      commande(david, "j;wob");
      await david.attendre("server-group-joined");

      const anonyme = await ClientTest.connecter({ port, nom: "alice" }); // même nom que la victime
      await anonyme.negocier();

      for (const requete of requetes) {
        const reponse = await anonyme.demander(requete, "server-error");

        assert.equal(reponse.msg, "Client non enregistré.", requete.action);
        assert.equal(anonyme.ferme, false, `${requete.action} a coupé la connexion`);
      }

      // Rien n'a changé pour les clients authentifiés.
      assert.deepEqual((await consulter(alice, "groups", "server-groups")).groups, ["wob"]);
      assert.deepEqual((await consulter(alice, "members;wob", "server-members")).members, ["alice", "david"]);
      assert.deepEqual((await consulter(alice, "messages;wob", "server-group-messages")).messages, []);
      assert.deepEqual((await consulter(alice, "ls", "server-clients")).clients, ["alice", "david", "vincent"]);

      for (const client of [alice, david, vincent]) {
        await barriere(client);
        for (const type of ["server-message", "server-broadcast", "server-group-message", "server-group-invitation"]) {
          assert.deepEqual(recus(client, type), [], `${client.nom} a reçu ${type}`);
        }
      }

      await anonyme.fermer();
    });

    it("une ligne en clair, sans canal protégé, ferme la connexion", async function () {
      const brut = await ClientTest.connecter({ port, nom: "alice" });

      brut.socket.write(`${JSON.stringify({ action: "client-list-clients", sender: "alice" })}\n`);
      await brut.attendreFermeture();
    });

    it("register et auth ne peuvent pas être envoyés avant l'échange de clés", async function () {
      const brut = await ClientTest.connecter({ port, nom: "eve" });

      brut.socket.write(`${JSON.stringify({ action: "register", name: "eve", password: "motdepasse-eve" })}\n`);
      await brut.attendreFermeture();
    });
  });

  describe("avec le nom d'un autre utilisateur dans la requête", function () {
    beforeEach(async function () {
      commande(alice, "cg;wob");
      await alice.attendre("server-group-created");
      commande(david, "j;wob");
      await david.attendre("server-group-joined");
    });

    it("la modération prétendue venir d'Alice par un non-créateur est refusée", async function () {
      const faux = (action, extra) => ({ action, sender: "alice", group: "wob", dest: "david", ...extra });

      for (const requete of [faux("kick", { reason: "x" }), faux("ban", { reason: "x" }), faux("unban"), faux("invite", { dest: "vincent" })]) {
        vincent.envoyer(requete);
        const reponse = await vincent.attendre("server-error");

        assert.match(reponse.msg, /n'êtes pas membre|Seul le créateur/, requete.action);
      }

      david.envoyer(faux("kick", { dest: "alice", reason: "x" }));
      assert.equal((await david.attendre("server-error")).msg, "Seul le créateur peut modérer ce groupe.");

      assert.deepEqual((await consulter(alice, "members;wob", "server-members")).members, ["alice", "david"]);
      await barriere(vincent);
      assert.deepEqual(recus(vincent, "server-group-invitation"), []);
    });

    it("un non-membre ne peut pas écrire, lire ni quitter le groupe au nom d'Alice", async function () {
      for (const requete of [
        { action: "gbroadcast", sender: "alice", group: "wob", msg: "usurpation" },
        { action: "msgs", sender: "alice", group: "wob" },
        { action: "members", sender: "alice", group: "wob" },
        { action: "states", sender: "alice", group: "wob" },
        { action: "leave", sender: "alice", group: "wob" },
      ]) {
        vincent.envoyer(requete);

        assert.equal((await vincent.attendre("server-error")).msg, "Vous n'êtes pas membre du groupe wob.", requete.action);
      }

      assert.deepEqual((await consulter(alice, "members;wob", "server-members")).members, ["alice", "david"]);
      assert.deepEqual((await consulter(alice, "messages;wob", "server-group-messages")).messages, []);
    });

    it("créer ou rejoindre un groupe avec sender « alice » agit pour le compte réel", async function () {
      vincent.envoyer({ action: "cgroupe", sender: "alice", group: "vgroupe" });
      const creation = await vincent.attendre("server-group-created");
      assert.equal(creation.sender, "vincent");

      const etats = (await consulter(vincent, "states;vgroupe", "server-group-states")).states;
      assert.equal(etats[0].actor, "vincent");

      vincent.envoyer({ action: "join", sender: "alice", group: "wob" });
      assert.equal((await vincent.attendre("server-group-joined")).sender, "vincent");
      assert.deepEqual((await consulter(alice, "members;wob", "server-members")).members, ["alice", "david", "vincent"]);
    });

    it("s'authentifier ou s'inscrire sous un autre nom pendant une session est refusé, l'identité ne change pas", async function () {
      const reauth = await alice.demander({ action: "auth", name: "david", password: "motdepasse-david" }, "auth-result");
      assert.deepEqual(reauth, { action: "auth-result", ok: false, code: "already-authenticated" });

      const inscription = await alice.demander({ action: "register", name: "nouveau", password: "motdepasse-nouveau" }, "auth-result");
      assert.deepEqual(inscription, { action: "auth-result", ok: false, code: "already-authenticated" });

      commande(alice, "s;david;qui suis-je");
      assert.deepEqual(await david.attendre("server-message"), { sender: "alice", action: "server-message", msg: "qui suis-je" });
      assert.deepEqual((await consulter(david, "ls", "server-clients")).clients, ["alice", "david", "vincent"]);
    });
  });
});