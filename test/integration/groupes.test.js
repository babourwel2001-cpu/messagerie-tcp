// Groupes, invitations, départs et modération avec Alice (créatrice), David et Vincent.
const assert = require("node:assert/strict");

const { verifierRienOuvert } = require("./client");
const { lancerServeur, ouvrirClients, commande, barriere, recus } = require("./lancer");

describe("Groupes et modération sur TCP", function () {
  this.timeout(15000);

  let server;
  let alice;
  let david;
  let vincent;

  beforeEach(async function () {
    const lancement = await lancerServeur();
    server = lancement.server;
    ({ alice, david, vincent } = await ouvrirClients(lancement.port));
  });

  afterEach(async function () {
    await Promise.all([alice, david, vincent].map((c) => c?.fermer()));
    await server.arreter();
    verifierRienOuvert();
  });

  // Demande une consultation et renvoie la réponse.
  async function consulter(client, ligne, action) {
    commande(client, ligne);

    return client.attendre(action);
  }

  const membres = async (client, groupe = "wob") => (await consulter(client, `members;${groupe}`, "server-members")).members;
  const types = async (client, groupe = "wob") => (await consulter(client, `states;${groupe}`, "server-group-states")).states.map((e) => e.type);

  async function creerWobAvecDavid() {
    commande(alice, "cg;wob");
    await alice.attendre("server-group-created");
    commande(david, "j;wob");
    await david.attendre("server-group-joined");
  }

  it("Alice crée wob, David le rejoint, Alice écrit au groupe : membres, destinataires et historique", async function () {
    commande(alice, "cg;wob");
    const creation = await alice.attendre("server-group-created");
    assert.equal(creation.group, "wob");

    assert.deepEqual((await consulter(david, "groups", "server-groups")).groups, ["wob"]);

    commande(david, "j;wob");
    const adhesion = await david.attendre("server-group-joined");
    assert.equal(adhesion.sender, "david");

    assert.deepEqual(await membres(alice), ["alice", "david"]);

    commande(alice, "bg;wob;hello world");

    // Les membres, l'expéditrice comprise, reçoivent le message exactement une fois.
    for (const membre of [alice, david]) {
      const recu = await membre.attendre("server-group-message");

      assert.deepEqual(recu, { sender: "alice", group: "wob", msg: "hello world", action: "server-group-message" });
    }

    // Vincent, non-membre : rien reçu (barrière puis observation bornée).
    await barriere(vincent);
    assert.deepEqual(recus(vincent, "server-group-message"), []);
    assert.deepEqual(await vincent.observer(150, (m) => m.action === "server-group-message"), []);

    for (const membre of [alice, david]) {
      await barriere(membre);
      assert.deepEqual(recus(membre, "server-group-message"), [], `${membre.nom} l'a reçu deux fois`);
    }

    // Historique du groupe : un seul message.
    const historique = (await consulter(david, "messages;wob", "server-group-messages")).messages;

    assert.equal(historique.length, 1);
    assert.equal(historique[0].sender, "alice");
    assert.equal(historique[0].msg, "hello world");
  });

  it("Vincent, non-membre, n'accède ni au contenu, ni aux membres, ni aux états, et ne peut pas écrire", async function () {
    await creerWobAvecDavid();
    commande(alice, "bg;wob;secret");
    await alice.attendre("server-group-message");

    for (const ligne of ["messages;wob", "members;wob", "states;wob", "bg;wob;intrus"]) {
      const reponse = await consulter(vincent, ligne, "server-error");

      assert.equal(reponse.msg, "Vous n'êtes pas membre du groupe wob.", ligne);
    }

    // Son message n'a pas été ajouté au groupe.
    const historique = (await consulter(alice, "messages;wob", "server-group-messages")).messages;

    assert.deepEqual(historique.map((m) => m.msg), ["secret"]);
  });

  it("invitation : seule la créatrice invite, l'invité est notifié et peut rejoindre, puis partir", async function () {
    await creerWobAvecDavid();

    const refus = await consulter(david, "invite;wob;vincent", "server-error");
    assert.equal(refus.msg, "Seul le créateur peut inviter des utilisateurs.");
    await barriere(vincent);
    assert.deepEqual(recus(vincent, "server-group-invitation"), [], "Vincent a été notifié d'une invitation refusée");

    commande(alice, "invite;wob;vincent");

    const confirmation = await alice.attendre("server-group-invited");
    assert.equal(confirmation.dest, "vincent");

    const invitation = await vincent.attendre("server-group-invitation");
    assert.deepEqual([invitation.sender, invitation.group], ["alice", "wob"]);

    commande(vincent, "j;wob");
    await vincent.attendre("server-group-joined");
    assert.deepEqual(await membres(alice), ["alice", "david", "vincent"]);

    commande(vincent, "leave;wob");
    const depart = await vincent.attendre("server-group-left");
    assert.equal(depart.sender, "vincent");
    assert.deepEqual(await membres(alice), ["alice", "david"]);

    // Il n'a plus accès au groupe.
    assert.equal((await consulter(vincent, "members;wob", "server-error")).msg, "Vous n'êtes pas membre du groupe wob.");
  });

  it("kick : réservé à la créatrice, retire le membre, qui peut revenir ; ban l'empêche jusqu'à unban", async function () {
    await creerWobAvecDavid();
    commande(vincent, "j;wob");
    await vincent.attendre("server-group-joined");

    // David n'est pas créateur : refus, rien ne change.
    const refus = await consulter(david, "kick;wob;vincent;x", "server-error");
    assert.equal(refus.msg, "Seul le créateur peut modérer ce groupe.");
    assert.deepEqual(await membres(alice), ["alice", "david", "vincent"]);

    // Kick par Alice.
    commande(alice, "kick;wob;david;spam");
    const exclusion = await alice.attendre("server-group-kicked");
    assert.deepEqual([exclusion.dest, exclusion.reason], ["david", "spam"]);
    assert.deepEqual(await membres(alice), ["alice", "vincent"]);
    assert.equal((await consulter(david, "messages;wob", "server-error")).msg, "Vous n'êtes pas membre du groupe wob.");

    // Un exclu (non banni) peut revenir : les groupes sont ouverts.
    commande(david, "j;wob");
    await david.attendre("server-group-joined");

    // Ban de Vincent : il sort et ne peut plus rejoindre.
    commande(alice, "ban;wob;vincent;troll");
    const bannissement = await alice.attendre("server-group-banned");
    assert.deepEqual([bannissement.dest, bannissement.reason], ["vincent", "troll"]);
    assert.deepEqual(await membres(alice), ["alice", "david"]);

    assert.equal((await consulter(vincent, "j;wob", "server-error")).msg, "Vous êtes banni du groupe wob.");
    assert.deepEqual(await membres(alice), ["alice", "david"]);

    // Unban, puis retour possible.
    commande(alice, "unban;wob;vincent");
    await alice.attendre("server-group-unbanned");

    commande(vincent, "j;wob");
    await vincent.attendre("server-group-joined");
    assert.deepEqual(await membres(alice), ["alice", "david", "vincent"]);

    // Cas refusés : kick d'un non-membre, unban d'un non banni.
    const nonMembre = await consulter(alice, "kick;wob;personne;x", "server-error");
    assert.match(nonMembre.msg, /n'est pas membre/);
    assert.match((await consulter(alice, "unban;wob;vincent", "server-error")).msg, /n'est pas banni/);

    // Historique des événements, dans l'ordre.
    assert.deepEqual(await types(alice), [
      "group-created",
      "user-joined", // david
      "user-joined", // vincent
      "user-kicked",
      "user-joined", // david revient
      "user-banned",
      "user-unbanned",
      "user-joined", // vincent revient
    ]);
  });

  it("kick et ban : le serveur ne prévient que l'auteur (comportement actuel, à confirmer avec ton collègue)", async function () {
    await creerWobAvecDavid();

    commande(alice, "kick;wob;david;spam");
    await alice.attendre("server-group-kicked");

    await barriere(david);
    assert.deepEqual(recus(david, "server-group-kicked"), []);
  });

  it("les commandes de groupe sont refusées proprement : groupe inconnu, doublon, déjà membre", async function () {
    commande(alice, "cg;wob");
    await alice.attendre("server-group-created");

    assert.match((await consulter(alice, "cg;wob", "server-error")).msg, /existe/i);
    assert.match((await consulter(alice, "j;wob", "server-error")).msg, /déjà membre/);
    assert.match((await consulter(alice, "j;inconnu", "server-error")).msg, /./);
    assert.equal(alice.ferme, false);
  });
});
