const assert = require("node:assert/strict");

const { ClientTest, verifierRienOuvert } = require("./client");
const { lancerServeur, ouvrirClients, reconnecter, commande, barriere, sonder } = require("./lancer");

describe("Départs, coupures et reconnexions", function () {
  this.timeout(15000);

  let server;
  let port;
  let alice;
  let david;
  let vincent;

  beforeEach(async function () {
    ({ server, port } = await lancerServeur());
    ({ alice, david, vincent } = await ouvrirClients(port));

    // Alice crée wob ; David et Vincent le rejoignent.
    commande(alice, "cg;wob");
    await alice.attendre("server-group-created");

    for (const membre of [david, vincent]) {
      commande(membre, "j;wob");
      await membre.attendre("server-group-joined");
    }
  });

  afterEach(async function () {
    await Promise.all([alice, david, vincent].map((c) => c?.fermer()));
    await server.arreter();
    verifierRienOuvert();
  });


  it("q; : David reçoit au revoir, sa connexion est fermée, il disparaît de la liste et des groupes", async function () {
    commande(david, "q");

    const adieu = await david.attendre("server-goodbye");
    assert.equal(adieu.msg, "Au revoir david");

    await david.attendreFermeture();

    // La liste et les groupes sont mis à jour une fois la fermeture détectée par le serveur.
    const liste = await sonder(alice, "ls", "server-clients", (r) => !r.clients.includes("david"));
    assert.deepEqual(liste.clients, ["alice", "vincent"]);

    commande(alice, "members;wob");
    assert.deepEqual((await alice.attendre("server-members")).members, ["alice", "vincent"]);

    commande(alice, "states;wob");
    const etats = (await alice.attendre("server-group-states")).states;
    const deconnexion = etats.find((e) => e.type === "user-disconnected");

    assert.equal(deconnexion?.actor, "david", "événement user-disconnected attendu");
  });

  it("coupure brutale : Vincent disparaît de la liste et des groupes, le serveur reste utilisable", async function () {
    await vincent.couper();

    const liste = await sonder(alice, "ls", "server-clients", (r) => !r.clients.includes("vincent"));
    assert.deepEqual(liste.clients, ["alice", "david"]);

    commande(alice, "members;wob");
    assert.deepEqual((await alice.attendre("server-members")).members, ["alice", "david"]);

    // Les autres clients continuent de communiquer.
    commande(alice, "s;david;toujours là ?");
    assert.equal((await david.attendre("server-message")).msg, "toujours là ?");

    // Et un nouveau client peut s'inscrire.
    const eve = await (await ClientTest.connecter({ port, nom: "eve" })).ouvrirSession();
    assert.deepEqual((await barriere(eve)).clients, ["alice", "david", "eve"]);
    await eve.fermer();
  });

  it("un compte peut se reconnecter après une coupure, mais pas pendant que sa session existe", async function () {
    // Pendant que David est connecté : refus.
    const doublon = await ClientTest.connecter({ port, nom: "david" });
    await doublon.negocier();

    const refus = await doublon.demander({ action: "auth", name: "david", password: "motdepasse-david" }, "auth-result");
    assert.equal(refus.ok, false);
    await doublon.fermer();

    // Après coupure brutale : reconnexion possible, et il retrouve le groupe.
    await david.couper();
    await sonder(alice, "ls", "server-clients", (r) => !r.clients.includes("david"));

    const retour = await reconnecter(port, "david");
    commande(retour, "ls");
    assert.deepEqual((await retour.attendre("server-clients")).clients, ["alice", "david", "vincent"]);

    // Il n'est plus membre de wob : sa déconnexion l'avait retiré (règle actuelle du serveur).
    commande(retour, "members;wob");
    assert.equal((await retour.attendre("server-error")).msg, "Vous n'êtes pas membre du groupe wob.");

    await retour.fermer();
  });
});
