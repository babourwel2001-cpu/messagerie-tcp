// Canal protégé de la messagerie : ECDH, HKDF, AES, HMAC, cadrage.
//
// Rôle de ce fichier : tout ce qui protège les échanges entre un
// client et le serveur, plus le hachage bcrypt des mots de passe.
// Il est partagé par le client et le serveur, dans src/common,
// pour qu'ils parlent exactement le même protocole.
//
// Le canal, en résumé :
//   1. Chaque côté génère une paire ECDH éphémère et un nonce,
//      ils échangent les clés publiques et calculent le même secret.
//   2. HKDF dérive du secret deux clés de session, une pour
//      chiffrer en AES-256-CBC, une pour authentifier en HMAC.
//   3. Chaque message part dans une enveloppe chiffrée et signée,
//      avec un IV neuf et un numéro de séquence anti-rejeu.
//   4. Sur TCP, chaque enveloppe est un JSON terminé par un retour
//      à la ligne, le cadrage qui permet de reconstituer les
//      messages malgré les fragmentations du flux.
//
// Plan du fichier :
//   1. Constantes et décodage Base64 strict.
//   2. Échange de clés ECDH et dérivation HKDF.
//   3. Enveloppes protégées, création et ouverture.
//   4. Compteur de séquence anti-rejeu.
//   5. Cadrage TCP, encodage et extraction.
//   6. Mots de passe bcrypt.

const {
  createECDH,
  randomBytes,
  hkdfSync,
  createCipheriv,
  createDecipheriv,
  createHmac,
  timingSafeEqual,
} = require("node:crypto");

const bcrypt = require("bcrypt");

// Courbe elliptique de l'échange de clés, point non compressé.
const CURVE = "prime256v1";
const PUBLIC_KEY_BYTES = 65;
const NONCE_BYTES = 32;

// Format des enveloppes protégées.
const ENVELOPE_VERSION = 1;
const IV_BYTES = 16;
const MAC_BYTES = 32;

// Bornes anti-abus : une enveloppe ou un tampon trop grand est
// refusé avant tout traitement.
const MAX_ENVELOPE_BYTES = 16384;
const MAX_BUFFER_BYTES = 65536;
const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER;

// Limite imposée par bcrypt pour le mot de passe en clair.
const MAX_PASSWORD_BYTES = 72;

// ------------------------------------------------------------------
// 1. Décodage Base64 strict
// ------------------------------------------------------------------
// Buffer.from est tolérant : il ignore les caractères invalides.
// On ré-encode donc le résultat et on compare, pour n'accepter que
// du Base64 canonique, exactement à la taille attendue.

function decodeBase64Strict(value, expectedBytes) {
  const expectedCharacters = 4 * Math.ceil(expectedBytes / 3);

  if (typeof value !== "string" || value.length !== expectedCharacters) {
    throw new Error("Encodage ou taille invalide.");
  }

  const decoded = Buffer.from(value, "base64");

  if (
    decoded.length !== expectedBytes ||
    decoded.toString("base64") !== value
  ) {
    throw new Error("Encodage ou taille invalide.");
  }

  return decoded;
}

// Même vérification, sans taille imposée, pour le texte chiffré
// dont la longueur dépend du message.
function decodeBase64Canonical(value) {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("Encodage ou taille invalide.");
  }

  const decoded = Buffer.from(value, "base64");

  if (decoded.length === 0 || decoded.toString("base64") !== value) {
    throw new Error("Encodage ou taille invalide.");
  }

  return decoded;
}

// Clé publique ECDH non compressée : 65 octets, premier octet 0x04.
function decodePublicKey(value) {
  const publicKey = decodeBase64Strict(value, PUBLIC_KEY_BYTES);

  if (publicKey[0] !== 0x04) {
    throw new Error("Format de clé publique invalide.");
  }

  return publicKey;
}

function decodeNonce(value) {
  return decodeBase64Strict(value, NONCE_BYTES);
}

// ------------------------------------------------------------------
// 2. Échange de clés ECDH et dérivation HKDF
// ------------------------------------------------------------------

// Crée une paire éphémère et un nonce pour une connexion.
// computeSecret combine notre clé privée avec la clé publique
// distante : les deux côtés obtiennent le même secret, sans
// jamais l'avoir transmis sur le réseau.
function createKeyExchange() {
  const ecdh = createECDH(CURVE);
  ecdh.generateKeys();

  const publicKey = ecdh
    .getPublicKey(undefined, "uncompressed")
    .toString("base64");
  const nonce = randomBytes(NONCE_BYTES).toString("base64");

  return {
    publicKey,
    nonce,

    computeSecret(remotePublicKey) {
      const decodedKey = decodePublicKey(remotePublicKey);

      try {
        return ecdh.computeSecret(decodedKey);
      } catch {
        throw new Error("Clé publique distante invalide.");
      }
    },
  };
}

// Dérive les clés de session du secret ECDH et des deux nonces.
// Le sel est le nonce du client suivi du nonce du serveur, le
// contexte distingue cet usage de HKDF des autres protocoles.
// Les 32 premiers octets chiffrent en AES, les 32 suivants
// authentifient en HMAC : deux clés, deux usages, jamais la même.
function deriverClesSession(secretPartage, clientNonce, serverNonce) {
  const entrees = [
    [secretPartage, 32],
    [clientNonce, NONCE_BYTES],
    [serverNonce, NONCE_BYTES],
  ];

  for (const [valeur, taille] of entrees) {
    if (!Buffer.isBuffer(valeur) || valeur.length !== taille) {
      throw new Error("Paramètres de dérivation invalides.");
    }
  }

  const salt = Buffer.concat([clientNonce, serverNonce]);
  const contexte = Buffer.from("messagerie-tcp-v1", "utf8");

  const material = Buffer.from(
    hkdfSync("sha256", secretPartage, salt, contexte, 64),
  );

  try {
    return {
      encryptionKey: Buffer.from(material.subarray(0, 32)),
      macKey: Buffer.from(material.subarray(32, 64)),
    };
  } finally {
    // Le matériau complet ne doit pas rester en mémoire.
    material.fill(0);
  }
}

// ------------------------------------------------------------------
// 3. Enveloppes protégées
// ------------------------------------------------------------------
// Une enveloppe contient version, expéditeur, destinataire,
// séquence, IV, texte chiffré et HMAC. Le HMAC couvre tout,
// en-tête comprise : modifier un seul champ fait échouer
// l'ouverture, avant tout déchiffrement.

function validerNom(valeur, messageErreur) {
  if (
    typeof valeur !== "string" ||
    valeur.trim() === "" ||
    valeur.length > 30
  ) {
    throw new Error(messageErreur);
  }
}

function validerSequence(sequence) {
  if (
    !Number.isInteger(sequence) ||
    sequence < 0 ||
    sequence > MAX_SEQUENCE
  ) {
    throw new Error("Séquence invalide.");
  }
}

function validerClesSession(clesSession) {
  if (
    !clesSession ||
    !Buffer.isBuffer(clesSession.encryptionKey) ||
    !Buffer.isBuffer(clesSession.macKey) ||
    clesSession.encryptionKey.length !== 32 ||
    clesSession.macKey.length !== 32
  ) {
    throw new Error("Clés de session invalides.");
  }
}

// Octets couverts par le HMAC. Les zéros séparent expéditeur et
// destinataire pour éviter les ambiguïtés de concaténation.
function construireDonneesHmac(version, sender, recipient, sequence, iv, ciphertext) {
  const enTete = Buffer.concat([
    Buffer.from([version]),
    Buffer.from(sender, "utf8"),
    Buffer.from([0]),
    Buffer.from(recipient, "utf8"),
    Buffer.from([0]),
  ]);

  const sequenceBuffer = Buffer.alloc(8);
  sequenceBuffer.writeBigUInt64BE(BigInt(sequence));

  return Buffer.concat([enTete, sequenceBuffer, iv, ciphertext]);
}

function calculerMac(clesSession, donneesHmac) {
  return createHmac("sha256", clesSession.macKey)
    .update(donneesHmac)
    .digest();
}

// Chiffre un message et calcule son HMAC.
// Un IV neuf à chaque envoi : deux fois le même message donne
// deux enveloppes différentes.
function creerEnveloppe(clesSession, sender, recipient, sequence, message) {
  validerNom(sender, "Expéditeur invalide.");
  validerNom(recipient, "Destinataire invalide.");
  validerSequence(sequence);
  validerClesSession(clesSession);

  if (typeof message !== "string" || message.length === 0) {
    throw new Error("Message invalide.");
  }

  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-cbc", clesSession.encryptionKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(message, "utf8"),
    cipher.final(),
  ]);

  const mac = calculerMac(
    clesSession,
    construireDonneesHmac(
      ENVELOPE_VERSION,
      sender,
      recipient,
      sequence,
      iv,
      ciphertext,
    ),
  );

  return {
    version: ENVELOPE_VERSION,
    sender,
    recipient,
    sequence,
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    mac: mac.toString("base64"),
  };
}

// Vérifie le HMAC, en temps constant, puis déchiffre.
// Toute altération, IV, chiffré, HMAC, séquence, expéditeur,
// est refusée avant l'exécution de la commande.
function ouvrirEnveloppe(clesSession, enveloppe) {
  validerClesSession(clesSession);

  if (
    typeof enveloppe !== "object" ||
    enveloppe === null ||
    Array.isArray(enveloppe)
  ) {
    throw new Error("Enveloppe invalide.");
  }

  if (enveloppe.version !== ENVELOPE_VERSION) {
    throw new Error("Version d'enveloppe invalide.");
  }

  validerNom(enveloppe.sender, "Expéditeur invalide.");
  validerNom(enveloppe.recipient, "Destinataire invalide.");
  validerSequence(enveloppe.sequence);

  const iv = decodeBase64Strict(enveloppe.iv, IV_BYTES);
  const ciphertext = decodeBase64Canonical(enveloppe.ciphertext);
  const mac = decodeBase64Strict(enveloppe.mac, MAC_BYTES);

  const macAttendu = calculerMac(
    clesSession,
    construireDonneesHmac(
      enveloppe.version,
      enveloppe.sender,
      enveloppe.recipient,
      enveloppe.sequence,
      iv,
      ciphertext,
    ),
  );

  if (!timingSafeEqual(mac, macAttendu)) {
    throw new Error("HMAC invalide.");
  }

  const decipher = createDecipheriv(
    "aes-256-cbc",
    clesSession.encryptionKey,
    iv,
  );

  const message = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return message.toString("utf8");
}

// ------------------------------------------------------------------
// 4. Compteur de séquence anti-rejeu
// ------------------------------------------------------------------
// Une direction de communication, première séquence attendue 1.
// Le paramètre sequenceInitiale sert uniquement aux tests du
// dépassement du compteur.

function creerSequence(sequenceInitiale = 1) {
  if (
    !Number.isInteger(sequenceInitiale) ||
    sequenceInitiale < 1 ||
    sequenceInitiale > MAX_SEQUENCE
  ) {
    throw new Error("Séquence initiale invalide.");
  }

  let attendue = sequenceInitiale;

  return {
    prochaine() {
      if (attendue > MAX_SEQUENCE) {
        throw new Error("Séquence épuisée.");
      }

      return attendue;
    },

    verifier(sequence) {
      if (
        !Number.isInteger(sequence) ||
        sequence < 1 ||
        sequence > MAX_SEQUENCE ||
        sequence !== attendue
      ) {
        throw new Error("Séquence invalide.");
      }

      attendue = attendue === MAX_SEQUENCE ? MAX_SEQUENCE + 1 : attendue + 1;
    },
  };
}

// ------------------------------------------------------------------
// 5. Cadrage TCP
// ------------------------------------------------------------------
// Chaque enveloppe est un objet JSON suivi d'un retour à la ligne.
// Le récepteur accumule les octets et extrait les lignes complètes,
// ce qui reconstitue les messages malgré les fragmentations TCP.

function encoderEnveloppe(enveloppe) {
  if (
    typeof enveloppe !== "object" ||
    enveloppe === null ||
    Array.isArray(enveloppe)
  ) {
    throw new Error("Enveloppe invalide.");
  }

  const donnees = Buffer.from(JSON.stringify(enveloppe) + "\n", "utf8");

  if (donnees.length > MAX_ENVELOPE_BYTES) {
    throw new Error("Enveloppe trop grande.");
  }

  return donnees;
}

// Extrait les enveloppes complètes d'un tampon TCP.
// Retourne les enveloppes complètes et le fragment incomplet
// restant, à conserver pour la prochaine réception.
function extraireEnveloppes(tampon) {
  if (!Buffer.isBuffer(tampon)) {
    throw new Error("Tampon invalide.");
  }

  if (tampon.length > MAX_BUFFER_BYTES) {
    throw new Error("Tampon trop grand.");
  }

  const enveloppes = [];
  let reste = tampon;

  while (true) {
    const fin = reste.indexOf("\n");

    if (fin === -1) {
      break;
    }

    const ligne = reste.subarray(0, fin);
    reste = reste.subarray(fin + 1);

    if (ligne.length > MAX_ENVELOPE_BYTES) {
      throw new Error("Enveloppe trop grande.");
    }

    try {
      enveloppes.push(JSON.parse(ligne.toString("utf8")));
    } catch {
      throw new Error("Enveloppe invalide.");
    }
  }

  if (reste.length > MAX_BUFFER_BYTES) {
    throw new Error("Tampon trop grand.");
  }

  return { enveloppes, reste };
}

// ------------------------------------------------------------------
// 6. Mots de passe bcrypt
// ------------------------------------------------------------------
// Le hachage est différent du chiffrement : il ne doit pas être
// réversible. Le sel est généré automatiquement, le coût 10 rend
// les attaques par force brute lentes.

async function hashPassword(password) {
  return bcrypt.hash(password, 10);
}

async function verifyPassword(password, passwordHash) {
  return bcrypt.compare(password, passwordHash);
}

module.exports = {
  CURVE,
  PUBLIC_KEY_BYTES,
  NONCE_BYTES,
  ENVELOPE_VERSION,
  IV_BYTES,
  MAC_BYTES,
  MAX_ENVELOPE_BYTES,
  MAX_BUFFER_BYTES,
  MAX_SEQUENCE,
  MAX_PASSWORD_BYTES,
  decodePublicKey,
  decodeNonce,
  createKeyExchange,
  deriverClesSession,
  creerEnveloppe,
  ouvrirEnveloppe,
  creerSequence,
  encoderEnveloppe,
  extraireEnveloppes,
  hashPassword,
  verifyPassword,
};
