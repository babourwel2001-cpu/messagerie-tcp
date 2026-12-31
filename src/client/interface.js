// Affichage du client : texte simple ou plein écran blessed.
//
// Rôle de ce fichier : séparer l'affichage du réseau. client.js
// parle à une interface avec quatre gestes, afficher une ligne,
// afficher une erreur, mettre à jour le statut, fermer, et reçoit
// les lignes tapées par un rappel. Deux visages, même logique :
//   - texte : readline et couleurs kleur, par défaut ;
//   - plein écran : blessed, avec --ui, en-tête de statut, zone
//     de messages défilante, ligne de commande et barre d'aide.
//
// Sécurité d'affichage en plein écran : tout texte reçu passe par
// safeText, qui retire les séquences d'échappement terminal, pour
// qu'un message reçu ne puisse pas piloter l'écran.

const readline = require("node:readline");

const kleur = require("kleur");

// Évite que du contenu reçu soit interprété comme des séquences
// terminal : injection ANSI neutralisée avant affichage.
function safeText(value) {
  return String(value ?? "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

const AIDE = [
  "Commandes disponibles :",
  "register;motdepasse | login;motdepasse | history",
  "s;destinataire;message | b;message | ls | q",
  "cg;groupe | groups | j;groupe | members;groupe | leave;groupe",
  "bg;groupe;message | messages;groupe",
  "invite;groupe;utilisateur",
  "kick;groupe;utilisateur;raison",
  "ban;groupe;utilisateur;raison | unban;groupe;utilisateur",
  "states;groupe",
  "aide : afficher cette liste",
];

// Interface texte : readline, invite >, couleurs kleur.
function creerInterfaceTexte({ onLigne, onFermeture }) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: ">",
  });

  rl.on("line", onLigne);
  rl.on("close", onFermeture);

  return {
    afficher(texte, couleur = "white") {
      const colorer = kleur[couleur] || ((t) => t);
      console.log(colorer(texte));
      rl.prompt();
    },
    erreur(texte) {
      console.error(kleur.red(texte));
      rl.prompt();
    },
    statut() {
      // Pas d'en-tête en mode texte.
    },
    aide() {
      for (const ligne of AIDE) {
        console.log(ligne);
      }
      rl.prompt();
    },
    fermer() {
      rl.close();
    },
  };
}

// Interface plein écran blessed. Nécessite un terminal interactif.
function creerInterfacePleinEcran({ name, host, port, onLigne, onFermeture }) {
  const blessed = require("blessed");

  const screen = blessed.screen({
    smartCSR: true,
    title: `Messagerie TCP - ${name}`,
  });

  const header = blessed.box({
    parent: screen,
    top: 0,
    left: 0,
    width: "100%",
    height: 3,
    border: { type: "line" },
    tags: false,
    content: ` ${name} | ${host}:${port} | Connexion...`,
    style: {
      fg: "white",
      border: { fg: "cyan" },
    },
  });

  const output = blessed.log({
    parent: screen,
    top: 3,
    bottom: 4,
    left: 0,
    width: "100%",
    label: " Messages ",
    border: { type: "line" },
    tags: false,
    mouse: true,
    keys: false,
    scrollable: true,
    alwaysScroll: true,
    scrollback: 1000,
    scrollbar: {
      ch: " ",
      style: { bg: "cyan" },
    },
    style: {
      fg: "white",
      border: { fg: "blue" },
    },
  });

  const input = blessed.textbox({
    parent: screen,
    bottom: 1,
    left: 0,
    width: "100%",
    height: 3,
    label: " Commande — Entrée pour envoyer ",
    border: { type: "line" },
    inputOnFocus: false,
    keys: true,
    mouse: true,
    tags: false,
    style: {
      fg: "white",
      border: { fg: "green" },
    },
  });

  blessed.box({
    parent: screen,
    bottom: 0,
    left: 0,
    width: "100%",
    height: 1,
    tags: false,
    content: " aide : commandes | q : quitter | Ctrl+C : fermer",
    style: {
      fg: "black",
      bg: "cyan",
    },
  });

  let fermee = false;

  function afficher(texte) {
    if (fermee) return;
    output.log(safeText(texte));
    screen.render();
  }

  function reprendreSaisie() {
    if (fermee) return;
    input.focus();
    input.readInput();
    screen.render();
  }

  input.on("click", reprendreSaisie);

  input.on("submit", (line) => {
    input.clearValue();

    if (line.trim() !== "") {
      afficher(`> ${line}`);
    }

    onLigne(line);
    setImmediate(reprendreSaisie);
  });

  input.on("cancel", () => {
    setImmediate(reprendreSaisie);
  });

  screen.key(["C-c"], () => onLigne("q"));

  reprendreSaisie();

  return {
    afficher,
    erreur(texte) {
      afficher(`[Erreur] ${texte}`);
    },
    statut(statut) {
      if (fermee) return;
      header.setContent(
        ` ${safeText(name)} | ${safeText(host)}:${port} | ${statut}`,
      );
      screen.render();
    },
    aide() {
      for (const ligne of AIDE) {
        afficher(ligne);
      }
    },
    fermer() {
      if (fermee) return;
      fermee = true;
      screen.destroy();
      onFermeture();
    },
  };
}

module.exports = {
  creerInterfaceTexte,
  creerInterfacePleinEcran,
  safeText,
};
