// Persistance SQLite : comptes et historique des messages.
//
// Rôle de ce fichier : la seule porte d'entrée vers la base.
// Deux tables, users pour les comptes, messages pour l'historique
// persistant de chaque compte. Toutes les requêtes sont
// paramétrées, jamais de concaténation de valeurs dans le SQL.
//
// La base vit dans data/chat.db par défaut, DB_FILE permet de la
// déplacer, et les tests utilisent :memory: pour une base neuve
// à chaque fois.

const fs = require("node:fs");
const path = require("node:path");

const sqlite3 = require("sqlite3");

// Types de messages gardés dans l'historique d'un compte.
const KINDS = ["private", "private-in", "broadcast", "group"];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);`;

// La connexion ouverte, une seule pour tout le serveur.
let db = null;

// sqlite3 est à callbacks : ces trois aides le rendent en promesses.
// run pour écrire, get pour une ligne, all pour plusieurs.
function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
  });
}

function all(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

// Ouvre la base, crée le dossier si besoin, active les clés
// étrangères et crée les tables si elles n'existent pas.
async function open(
  file = process.env.DB_FILE ||
    path.join(__dirname, "..", "..", "data", "chat.db"),
) {
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }

  await new Promise((resolve, reject) => {
    db = new sqlite3.Database(file, (err) => (err ? reject(err) : resolve()));
  });

  await run("PRAGMA foreign_keys = ON");
  await new Promise((resolve, reject) =>
    db.exec(SCHEMA, (err) => (err ? reject(err) : resolve())),
  );
}

function close() {
  return new Promise((resolve, reject) => {
    if (!db) return resolve();

    db.close((err) => {
      db = null;
      if (err) reject(err);
      else resolve();
    });
  });
}

// Crée un compte. Le nom unique est garanti par la table :
// un doublon lève SQLITE_CONSTRAINT, traduit par auth.js.
async function createUser(name, passwordHash) {
  const result = await run(
    "INSERT INTO users (name, password_hash) VALUES (?, ?)",
    [name, passwordHash],
  );

  return result.lastID;
}

function findUserByName(name) {
  return get(
    "SELECT id, name, password_hash, created_at FROM users WHERE name = ?",
    [name],
  );
}

// Ajoute un message à l'historique d'un compte, type contrôlé.
async function addMessage(userId, kind, body) {
  if (!KINDS.includes(kind)) {
    throw new Error("Type de message inconnu : " + kind);
  }

  const result = await run(
    "INSERT INTO messages (user_id, kind, body) VALUES (?, ?, ?)",
    [userId, kind, body],
  );

  return result.lastID;
}

// Les derniers messages du compte, remis dans l'ordre chronologique.
async function listMessages(userId, limit = 50) {
  const rows = await all(
    "SELECT id, kind, body, created_at FROM messages WHERE user_id = ? ORDER BY id DESC LIMIT ?",
    [userId, limit],
  );

  return rows.reverse();
}

module.exports = {
  open,
  close,
  createUser,
  findUserByName,
  addMessage,
  listMessages,
  KINDS,
};
