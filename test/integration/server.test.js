const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("../../src/server/server");

describe("Démarrage du serveur TCP", function () {
  let server;

  beforeEach(async function () {
    server = createServer({ dbFile: ":memory:" });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
  });

  afterEach(async function () {
    if (!server?.listening) return;
    await server.arreter();
  });

  it("écoute sur un port attribué par le système", function () {
    assert.ok(server.address().port > 0);
  });
});
