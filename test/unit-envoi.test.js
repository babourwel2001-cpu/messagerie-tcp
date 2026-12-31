// File d'envoi bornée : pression inverse, drain, fermeture.
//
// Une fausse socket permet de contrôler exactement quand write()
// retourne false et quand drain arrive, sans dépendre du réseau.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { creerFileEnvoi } = require("../src/server/envoi");

class FausseSocket extends EventEmitter {
  constructor() {
    super();
    this.ecrits = [];
    this.accepte = true;
    this.destroyed = false;
  }

  write(donnees) {
    this.ecrits.push(donnees.toString());
    return this.accepte;
  }

  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

describe("File d'envoi bornée", function () {
  it("écrit tout de suite quand la socket accepte", function () {
    const socket = new FausseSocket();
    const file = creerFileEnvoi(socket);

    assert.equal(file.envoyer(Buffer.from("un")), true);
    assert.equal(file.envoyer(Buffer.from("deux")), true);
    assert.deepEqual(socket.ecrits, ["un", "deux"]);
    assert.equal(file.octetsEnFile, 0);
  });

  it("met en attente quand write retourne false, reprend sur drain", function () {
    const socket = new FausseSocket();
    const file = creerFileEnvoi(socket);

    socket.accepte = false;
    file.envoyer(Buffer.from("premier"));
    file.envoyer(Buffer.from("deuxième"));
    file.envoyer(Buffer.from("troisième"));

    // Seul le premier est parti, le reste attend drain.
    assert.deepEqual(socket.ecrits, ["premier"]);
    assert.equal(file.enAttenteDrain, true);
    assert.ok(file.octetsEnFile > 0);

    socket.accepte = true;
    socket.emit("drain");

    // Tout part, dans l'ordre.
    assert.deepEqual(socket.ecrits, ["premier", "deuxième", "troisième"]);
    assert.equal(file.octetsEnFile, 0);
    assert.equal(file.enAttenteDrain, false);
  });

  it("ferme la connexion lente quand la file dépasse la borne", function () {
    const socket = new FausseSocket();
    const file = creerFileEnvoi(socket, { maxOctets: 8 });

    socket.accepte = false;
    assert.equal(file.envoyer(Buffer.from("123456")), true);

    // 6 octets partis, 8 en file : un de plus dépasse la borne.
    assert.equal(file.envoyer(Buffer.from("12345678")), true);
    assert.equal(file.envoyer(Buffer.from("x")), false);
    assert.equal(socket.destroyed, true);

    // Après fermeture, plus rien ne part.
    assert.equal(file.envoyer(Buffer.from("y")), false);
  });

  it("ne fait rien sur une socket déjà détruite", function () {
    const socket = new FausseSocket();
    const file = creerFileEnvoi(socket);

    socket.destroy();
    assert.equal(file.envoyer(Buffer.from("trop tard")), false);
    assert.deepEqual(socket.ecrits, []);
  });
});
