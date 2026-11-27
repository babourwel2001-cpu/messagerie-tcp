// Crée un serveur neuf, le fait écouter sur un port attribué, et renvoie { server, port }.
const { once } = require("node:events");

const { createServer } = require("../../src/server/server");
const { ClientTest } = require("./client");
const { parseCommand } = require("../../src/client/commands");

async function lancerServeur({ dbFile = ":memory:" } = {}) {
  const server = createServer({ dbFile });

  const ecoute = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ecoute;

  return { server, port: server.address().port };
}

// Trois clients authentifiés ou sinon plus....
async function ouvrirClients(port, noms = ["alice", "david", "vincent"]) {
  const clients = {};

  for (const nom of noms) {
    clients[nom] = await (await ClientTest.connecter({ port, nom })).ouvrirSession();
  }

  return clients;
}

// Reconnexion d'un compte déjà inscrit : négociation puis auth, sans register.
async function reconnecter(port, nom, motDePasse = `motdepasse-${nom}`) {
  const client = await ClientTest.connecter({ port, nom });
  await client.negocier();

  const reponse = await client.demander({ action: "auth", name: nom, password: motDePasse }, "auth-result");

  if (!reponse.ok) {
    throw new Error(`${nom} : reconnexion refusée (${reponse.code}).`);
  }

  return client;
}

function commande(client, ligne) {
  client.envoyer(parseCommand(ligne, client.nom));
}

async function barriere(client) {
  commande(client, "ls");

  return client.attendre("server-clients");
}

const recus = (client, action) => client.recus.filter((m) => m.action === action);

async function sonder(client, ligne, action, satisfait, { delai = 3000, intervalle = 25 } = {}) {
  const fin = Date.now() + delai;
  let derniere;

  for (;;) {
    commande(client, ligne);
    derniere = await client.attendre(action);

    if (satisfait(derniere)) {
      return derniere;
    }

    if (Date.now() > fin) {
      throw new Error(`${client.nom} : « ${ligne} » n'a pas atteint l'état attendu en ${delai} ms. Dernière réponse : ${JSON.stringify(derniere)}`);
    }

    await new Promise((resolve) => setTimeout(resolve, intervalle));
  }
}

module.exports = { lancerServeur, ouvrirClients, reconnecter, commande, barriere, recus, sonder };
