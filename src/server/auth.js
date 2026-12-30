// Inscription et connexion des comptes.
//
// Rôle de ce fichier : les règles des comptes, nom valide, mot de
// passe assez long, unicité du nom, et la vérification à la
// connexion. Les mots de passe sont hachés en bcrypt par
// crypto.js, jamais stockés ni comparés en clair.
//
// Convention de retour : { user, code } en cas de succès,
// { error, code } en cas de refus. Le code est stable et
// machine, le message est pour l'utilisateur.
//
// Sécurité : à la connexion, nom inconnu et mauvais mot de passe
// donnent exactement la même réponse, et le même travail bcrypt,
// pour ne pas révéler si un compte existe.

const database = require("./database");
const {
  hashPassword,
  verifyPassword,
  MAX_PASSWORD_BYTES,
} = require("../common/crypto");

const MIN_PASSWORD_LENGTH = 8;
const MAX_NAME_LENGTH = 30;
const NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

// Codes de résultat renvoyés au client dans auth-result.
const CODES = {
  REGISTERED: "registered",
  AUTHENTICATED: "authenticated",
  INVALID_NAME: "invalid-name",
  INVALID_PASSWORD: "invalid-password",
  NAME_TAKEN: "name-taken",
  BAD_CREDENTIALS: "bad-credentials",
  INSECURE_CHANNEL: "insecure-channel",
  ALREADY_AUTHENTICATED: "already-authenticated",
  ALREADY_ONLINE: "already-online",
  BUSY: "busy",
  SERVER_ERROR: "server-error",
};

// Hachage factice, calculé une fois, pour que la connexion d'un
// nom inconnu coûte le même temps bcrypt qu'un vrai compte.
let dummyHash = null;

async function getDummyHash() {
  if (!dummyHash) {
    dummyHash = await hashPassword("not-a-real-password");
  }

  return dummyHash;
}

// Réponse unique d'échec de connexion, sans indice.
const BAD_LOGIN = {
  error: "Nom ou mot de passe invalide.",
  code: CODES.BAD_CREDENTIALS,
};

// Crée un compte : nom au format strict, mot de passe entre
// 8 caractères et la limite bcrypt de 72 octets, nom unique.
async function register(name, password) {
  if (
    typeof name !== "string" ||
    name.length > MAX_NAME_LENGTH ||
    !NAME_PATTERN.test(name)
  ) {
    return {
      error: `Nom invalide (1 à ${MAX_NAME_LENGTH} lettres, chiffres, - ou _).`,
      code: CODES.INVALID_NAME,
    };
  }

  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return {
      error: `Mot de passe trop court (${MIN_PASSWORD_LENGTH} caractères minimum).`,
      code: CODES.INVALID_PASSWORD,
    };
  }

  if (Buffer.byteLength(password) > MAX_PASSWORD_BYTES) {
    return {
      error: `Mot de passe trop long (${MAX_PASSWORD_BYTES} octets maximum).`,
      code: CODES.INVALID_PASSWORD,
    };
  }

  try {
    const id = await database.createUser(name, await hashPassword(password));

    return { user: { id, name }, code: CODES.REGISTERED };
  } catch (err) {
    // La contrainte UNIQUE de la base tranche les courses entre
    // deux inscriptions simultanées du même nom.
    if (err.code === "SQLITE_CONSTRAINT") {
      return { error: "Ce nom est déjà utilisé.", code: CODES.NAME_TAKEN };
    }

    throw err;
  }
}

// Vérifie un compte. Même réponse et même coût bcrypt que le nom
// existe ou non, voir l'en-tête du fichier.
async function login(name, password) {
  if (typeof name !== "string" || typeof password !== "string") {
    return BAD_LOGIN;
  }

  const row = await database.findUserByName(name);
  const ok = await verifyPassword(
    password,
    row ? row.password_hash : await getDummyHash(),
  );

  if (!row || !ok) {
    return BAD_LOGIN;
  }

  return { user: { id: row.id, name: row.name }, code: CODES.AUTHENTICATED };
}

module.exports = { register, login, CODES };
