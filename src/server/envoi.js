// File d'envoi bornée pour une socket, pression inverse TCP.
//
// Rôle de ce fichier : écrire sur une socket sans jamais accumuler
// sans limite. Quand socket.write() retourne false, le tampon du
// système est plein, le client lit plus lentement qu'on écrit.
// On met alors les données suivantes en file, et on reprend
// l'écriture à l'événement drain, quand le tampon s'est vidé.
//
// La file est bornée : au-delà de la limite, la connexion lente
// est fermée plutôt que de laisser la mémoire du serveur gonfler.
// Un client lent ou malveillant ne peut donc pas faire grossir le
// serveur sans fin, et les autres clients ne sont pas ralentis.

const MAX_FILE_OCTETS = 1024 * 1024;

function creerFileEnvoi(socket, { maxOctets = MAX_FILE_OCTETS } = {}) {
  const file = [];
  let octetsEnFile = 0;
  let enAttenteDrain = false;
  let fermee = false;

  function vider() {
    while (file.length > 0) {
      const donnees = file[0];
      const accepte = socket.write(donnees);

      file.shift();
      octetsEnFile -= donnees.length;

      if (!accepte) {
        // Tampon plein : on attend drain avant de continuer.
        enAttenteDrain = true;
        socket.once("drain", () => {
          enAttenteDrain = false;
          vider();
        });
        return;
      }
    }
  }

  // Met des données en file et écrit ce qui peut l'être tout de
  // suite. Retourne false si la connexion a été fermée, file
  // pleine ou socket déjà détruite.
  function envoyer(donnees) {
    if (fermee || socket.destroyed) {
      return false;
    }

    if (octetsEnFile + donnees.length > maxOctets) {
      // Client trop lent : on ferme plutôt que d'accumuler.
      fermee = true;
      file.length = 0;
      octetsEnFile = 0;
      socket.destroy();
      return false;
    }

    file.push(donnees);
    octetsEnFile += donnees.length;

    if (!enAttenteDrain) {
      vider();
    }

    return true;
  }

  return {
    envoyer,
    // Pour les tests et le journal : taille actuelle de la file.
    get octetsEnFile() {
      return octetsEnFile;
    },
    get enAttenteDrain() {
      return enAttenteDrain;
    },
  };
}

module.exports = { creerFileEnvoi, MAX_FILE_OCTETS };
