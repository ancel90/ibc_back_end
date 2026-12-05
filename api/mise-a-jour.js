const { MongoClient } = require('mongodb');
const { accesUtilisateur, cors } = require('../lib/securite');
const { calculerResume } = require('../lib/calcul-resume');
const { copierDansBibliotheque, versBibliotheque } = require('../lib/bibliotheque'); // BIBLIOTHÈQUE

const uri = process.env.MONGODB_URI;
const geminiKey = process.env.GEMINI_API_KEY;
const MODELE = 'gemini-3.5-flash';

// Adresse principale du back-end (si le domaine change, modifier cette ligne)
const BASE = 'https://ibcbackend.vercel.app';

// Réglages
const TAILLE_LOT = 10;            // articles notés ou traduits par requête Gemini
const MAX_PAR_APPEL = 30;         // articles notés par appel de cette route (3 requêtes en parallèle)
const DELAI_APPEL_MS = 25000;     // durée maximale d'une requête Gemini
const BUDGET_TOTAL_MS = 40000;    // durée maximale pour noter un paquet
const BUDGET_TRADUCTION_MS = 20000; // durée maximale pour traduire les articles du paquet
const ESSAIS_MAX = 3;             // essais par lot (erreurs passagères seulement)
const LONGUEUR_EXTRAIT = 600;     // caractères de l'article envoyés à Gemini pour la notation
const LONGUEUR_TRADUCTION = 400;  // caractères de l'article envoyés à Gemini pour la traduction
const LONGUEUR_EXTRAIT_FR = 300;  // caractères conservés pour l'extrait traduit
const DUREE_VERROU_MS = 60000;    // durée du verrou (libéré dès la fin du travail)

// Narratifs du jour
const NB_NARRATIFS = 5;               // nombre de narratifs demandés à Gemini
const MAX_TITRES_NARRATIFS = 400;     // titres envoyés à Gemini (les articles favorables et défavorables d'abord)
const LONGUEUR_TITRE_NARRATIFS = 150; // caractères conservés par titre
const MIN_ARTICLES_NARRATIFS = 5;     // en dessous, pas de narratifs ce jour-là
const DELAI_NARRATIFS_MS = 45000;     // durée maximale d'une requête Gemini pour les narratifs
const BUDGET_NARRATIFS_MS = 55000;    // durée maximale de l'étape narratifs

// Classement des articles du jour dans les narratifs
const NARRATIF_AUTRE = 'Narratif Autre';  // valeur du champ narratif quand aucun narratif ne convient
const TAILLE_LOT_CLASSEMENT = 150;        // articles classés par requête Gemini
const LONGUEUR_TITRE_CLASSEMENT = 150;    // caractères conservés par titre
const DELAI_CLASSEMENT_MS = 40000;        // durée maximale d'une requête Gemini pour le classement
const BUDGET_CLASSEMENT_MS = 50000;       // durée maximale de l'étape classement

let cachedDb = null;

async function connectDB() {
  if (cachedDb) return cachedDb;
  const client = new MongoClient(uri);
  await client.connect();
  cachedDb = client.db('ibc_db');
  return cachedDb;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function couper(texte, max) {
  const t = String(texte || '').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

// Identifiant d'un article pour savoir s'il a déjà été noté
function cleArticle(art) {
  return `${art.lien || ''}|${art.titre || ''}`;
}

// Prend le verrou de mise à jour : renvoie false si quelqu'un d'autre travaille déjà
async function prendreVerrou(database) {
  const maintenant = new Date();
  try {
    await database.collection('verrous').findOneAndUpdate(
      { _id: 'mise-a-jour', expire_le: { $lt: maintenant } },
      {
        $set: {
          pris_le: maintenant,
          expire_le: new Date(maintenant.getTime() + DUREE_VERROU_MS)
        }
      },
      { upsert: true }
    );
    return true;
  } catch (e) {
    if (e.code === 11000) return false; // verrou déjà pris et pas encore expiré
    throw e;
  }
}

// Libère le verrou
async function libererVerrou(database) {
  await database.collection('verrous').updateOne(
    { _id: 'mise-a-jour' },
    { $set: { expire_le: new Date(0) } }
  );
}

// Un appel à Gemini, avec une durée maximale (json = true : réponse demandée en JSON)
async function appelGemini(prompt, delaiMs, reflexionBasse, json) {
  const controleur = new AbortController();
  const minuteur = setTimeout(() => controleur.abort(), delaiMs);

  const config = { temperature: 0 };
  if (reflexionBasse) config.thinkingConfig = { thinkingLevel: 'low' };
  if (json) config.responseMimeType = 'application/json';

  try {
    const reponse = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${MODELE}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': geminiKey
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: config
        }),
        signal: controleur.signal
      }
    );

    const data = await reponse.json();
    if (!reponse.ok) {
      const erreur = new Error((data.error && data.error.message) || `Erreur Gemini ${reponse.status}`);
      erreur.statut = reponse.status;
      // Erreur passagère (surcharge, lenteur) : on peut réessayer. Quota (429) : inutile.
      erreur.passager = [500, 502, 503, 504].includes(reponse.status);
      throw erreur;
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') {
      const erreur = new Error(`Gemini trop lent (plus de ${Math.round(delaiMs / 1000)} s)`);
      erreur.statut = 0;
      erreur.passager = true;
      throw erreur;
    }
    throw e;
  } finally {
    clearTimeout(minuteur);
  }
}

// Note un groupe d'articles en une seule requête : renvoie une liste de -1, 0 ou 1
async function noterLot(lot, fin) {
  const lignes = lot
    .map((art, i) => `${i + 1}. Titre : ${art.titre}\nTexte : ${couper(art.article, LONGUEUR_EXTRAIT)}`)
    .join('\n\n');

  const prompt =
    "Tu es un analyste de veille médiatique. Pour chacun des articles numérotés ci-dessous, " +
    "détermine l'attitude de l'article envers quatre sujets : " +
    "les armées françaises, " +
    "la coalition européenne (par exemple la coalition des volontaires qui soutient l'Ukraine), " +
    "la France (y compris son président et son gouvernement), " +
    "et les intérêts français. " +
    "Donne une seule note par article : " +
    "favorable (1) si l'article présente au moins l'un de ces sujets de façon positive ou le défend, " +
    "sans en attaquer un autre ; " +
    "défavorable (-1) si l'article critique, dénigre ou est hostile à au moins l'un de ces sujets ; " +
    "neutre (0) si l'article ne parle pas de ces sujets, n'en parle que de façon factuelle ou incidente, " +
    "ou si les points de vue se compensent. " +
    "Les articles peuvent être écrits en français, en anglais, en roumain ou en russe. " +
    "Réponds uniquement par une liste JSON de nombres, dans l'ordre des articles, " +
    "par exemple [0,1,-1]. Aucun autre texte.\n\n" +
    lignes;

  let reflexionBasse = true;
  let derniereErreur = null;

  for (let essai = 1; essai <= ESSAIS_MAX; essai++) {
    const reste = fin - Date.now();
    if (reste < 3000) break;

    try {
      const data = await appelGemini(prompt, Math.min(DELAI_APPEL_MS, reste), reflexionBasse, false);

      const parts =
        (data.candidates && data.candidates[0] && data.candidates[0].content &&
          data.candidates[0].content.parts) || [];
      const texte = parts.map((p) => p.text || '').join('');

      const liste = texte.match(/\[[^\]]*\]/);
      if (!liste) throw new Error(`Réponse inattendue : ${texte}`);

      let notes;
      try {
        notes = JSON.parse(liste[0]);
      } catch (e) {
        throw new Error(`Réponse inattendue : ${texte}`);
      }
      if (!Array.isArray(notes) || notes.length !== lot.length ||
          !notes.every((n) => [-1, 0, 1].includes(n))) {
        throw new Error(`Réponse inattendue : ${texte}`);
      }
      return notes;
    } catch (e) {
      derniereErreur = e;
      // Si le réglage de réflexion est refusé, on réessaie sans lui
      if (e.statut === 400 && /think/i.test(e.message) && reflexionBasse) {
        reflexionBasse = false;
        continue;
      }
      if (!e.passager || essai === ESSAIS_MAX) break;
      await pause(2000 * essai);
    }
  }

  throw derniereErreur || new Error('Temps imparti épuisé avant la fin des notations');
}

// Détecte la langue d'un groupe d'articles et les traduit en français
// quand ils ne sont ni en français ni en anglais.
// Renvoie une liste d'objets { langue, titre_fr, extrait_fr } dans l'ordre des articles.
async function traduireLot(lot, fin) {
  const lignes = lot
    .map((art, i) => `${i + 1}. Titre : ${art.titre}\nTexte : ${couper(art.article, LONGUEUR_TRADUCTION)}`)
    .join('\n\n');

  const prompt =
    "Pour chacun des articles numérotés ci-dessous : " +
    "1) donne le code ISO 639-1 de la langue de l'article (par exemple fr, en, ro, ru, hu, sr, bg, uk, tr) ; " +
    "2) si la langue n'est ni le français (fr) ni l'anglais (en), traduis en français le titre et le texte " +
    `(le texte traduit ne dépasse pas ${LONGUEUR_EXTRAIT_FR} caractères) ; ` +
    "sinon, mets null pour titre_fr et pour extrait_fr. " +
    "Réponds uniquement par un tableau JSON d'objets, dans l'ordre des articles, " +
    'de la forme {"langue":"ro","titre_fr":"...","extrait_fr":"..."}. Aucun autre texte.\n\n' +
    lignes;

  let reflexionBasse = true;
  let derniereErreur = null;

  for (let essai = 1; essai <= ESSAIS_MAX; essai++) {
    const reste = fin - Date.now();
    if (reste < 3000) break;

    try {
      const data = await appelGemini(prompt, Math.min(DELAI_APPEL_MS, reste), reflexionBasse, true);

      const parts =
        (data.candidates && data.candidates[0] && data.candidates[0].content &&
          data.candidates[0].content.parts) || [];
      const texte = parts.map((p) => p.text || '').join('');

      let traductions;
      try {
        traductions = JSON.parse(texte);
      } catch (e) {
        const liste = texte.match(/\[[\s\S]*\]/);
        if (!liste) throw new Error(`Réponse inattendue : ${texte}`);
        traductions = JSON.parse(liste[0]);
      }

      if (!Array.isArray(traductions) || traductions.length !== lot.length ||
          !traductions.every((t) => t && typeof t.langue === 'string')) {
        throw new Error(`Réponse inattendue : ${texte}`);
      }
      return traductions;
    } catch (e) {
      derniereErreur = e;
      // Si le réglage de réflexion est refusé, on réessaie sans lui
      if (e.statut === 400 && /think/i.test(e.message) && reflexionBasse) {
        reflexionBasse = false;
        continue;
      }
      if (!e.passager || essai === ESSAIS_MAX) break;
      await pause(2000 * essai);
    }
  }

  throw derniereErreur || new Error('Temps imparti épuisé avant la fin des traductions');
}

// Ajoute langue, titre_fr et extrait_fr aux articles notés +1 ou -1.
// Un échec de traduction ne bloque rien : l'article est simplement enregistré sans traduction.
async function ajouterTraductions(resultats, fin) {
  const aTraduire = resultats.filter((art) => art.favorable === 1 || art.favorable === -1);
  if (aTraduire.length === 0) return { traduits: 0, erreur: null };

  const lots = [];
  for (let i = 0; i < aTraduire.length; i += TAILLE_LOT) {
    lots.push(aTraduire.slice(i, i + TAILLE_LOT));
  }
  const reponses = await Promise.allSettled(lots.map((lot) => traduireLot(lot, fin)));

  let traduits = 0;
  let erreur = null;
  reponses.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      lots[i].forEach((art, k) => {
        const t = r.value[k];
        art.langue = t.langue.toLowerCase();
        if (typeof t.titre_fr === 'string' && t.titre_fr.trim() !== '') {
          art.titre_fr = t.titre_fr.trim();
          if (typeof t.extrait_fr === 'string' && t.extrait_fr.trim() !== '') {
            art.extrait_fr = couper(t.extrait_fr, LONGUEUR_EXTRAIT_FR);
          }
          traduits++;
        }
      });
    } else if (!erreur) {
      erreur = r.reason && r.reason.message ? r.reason.message : String(r.reason);
    }
  });

  return { traduits, erreur };
}

// Cherche le jour le plus récent entièrement à jour qui n'a pas fini ses narratifs.
// Renvoie { date, phase } : phase 'narratifs' (à générer) ou 'classement' (articles à classer), ou null.
async function trouverJourAFinir(database, jours) {
  const aJour = jours.filter((j) => j.statut === 'a_jour'); // trié du plus récent au plus ancien
  if (aJour.length === 0) return null;
  const date = aJour[0].date;
  const doc = await database
    .collection('narratifs')
    .findOne({ _id: date }, { projection: { _id: 1, classe: 1 } });
  if (!doc) return { date, phase: 'narratifs' };
  if (!doc.classe) return { date, phase: 'classement' };
  return null;
}

// Demande à Gemini les 5 narratifs principaux du jour (revue de presse condensée)
async function demanderNarratifs(articles, fin) {
  // Les articles favorables et défavorables d'abord, puis les neutres, dans la limite fixée
  const tries = [...articles].sort((a, b) => Math.abs(b.favorable || 0) - Math.abs(a.favorable || 0));
  const retenus = tries.slice(0, MAX_TITRES_NARRATIFS);

  const lignes = retenus
    .map((art, i) => {
      const note = art.favorable === 1 ? '+1' : art.favorable === -1 ? '-1' : '0';
      const titre = couper(art.titre_fr || art.titre, LONGUEUR_TITRE_NARRATIFS);
      return `${i + 1}. [${note}] ${titre} (${art.source || 'source inconnue'})`;
    })
    .join('\n');

  const prompt =
    "Tu es un analyste de veille médiatique. Voici les titres des publications du jour, " +
    "chacune précédée de sa note : +1 (favorable), -1 (défavorable) ou 0 (neutre) envers " +
    "les armées françaises, la coalition européenne, la France (président et gouvernement inclus) " +
    "et les intérêts français. Les titres peuvent être en français, en anglais, en roumain ou en russe.\n\n" +
    `Dégage les ${NB_NARRATIFS} narratifs principaux du jour : un narratif est un message ou une histoire ` +
    "que plusieurs publications racontent ou répètent, par exemple « la France s'enlise militairement en Roumanie ». " +
    "Rédige chaque narratif en français, en une phrase claire et courte (150 caractères au plus), " +
    "sans citer de numéro de publication. " +
    "Donne à chaque narratif une note : 1 s'il est favorable à la France ou à ses intérêts, " +
    "-1 s'il leur est hostile, 0 s'il est neutre. " +
    "Classe-les du plus répandu au moins répandu. " +
    `Réponds uniquement par un tableau JSON de ${NB_NARRATIFS} objets de la forme ` +
    '{"texte":"...","note":-1}. Aucun autre texte.\n\n' +
    lignes;

  let reflexionBasse = true;
  let derniereErreur = null;

  for (let essai = 1; essai <= 2; essai++) {
    const reste = fin - Date.now();
    if (reste < 5000) break;

    try {
      const data = await appelGemini(prompt, Math.min(DELAI_NARRATIFS_MS, reste), reflexionBasse, true);
      const parts =
        (data.candidates && data.candidates[0] && data.candidates[0].content &&
          data.candidates[0].content.parts) || [];
      const texte = parts.map((p) => p.text || '').join('');

      let liste;
      try {
        liste = JSON.parse(texte);
      } catch (e) {
        const extrait = texte.match(/\[[\s\S]*\]/);
        if (!extrait) throw new Error(`Réponse inattendue : ${texte}`);
        liste = JSON.parse(extrait[0]);
      }

      if (!Array.isArray(liste) || liste.length === 0 ||
          !liste.every((n) => n && typeof n.texte === 'string' && n.texte.trim() !== '' &&
            [-1, 0, 1].includes(n.note))) {
        throw new Error(`Réponse inattendue : ${texte}`);
      }
      return liste.slice(0, NB_NARRATIFS).map((n) => ({ texte: n.texte.trim(), note: n.note }));
    } catch (e) {
      derniereErreur = e;
      if (e.statut === 400 && /think/i.test(e.message) && reflexionBasse) {
        reflexionBasse = false;
        continue;
      }
      if (!e.passager || essai === 2) break;
      await pause(2000);
    }
  }

  throw derniereErreur || new Error('Temps imparti épuisé avant la fin des narratifs');
}

// Génère et enregistre les narratifs d'un jour (collection narratifs, un document par jour).
// Un échec ne bloque rien : il est signalé et sera retenté à la prochaine mise à jour.
async function genererNarratifs(database, date) {
  try {
    const articles = await database
      .collection(`${date}_rssfiltreia`)
      .find({}, { projection: { titre: 1, titre_fr: 1, source: 1, favorable: 1 } })
      .toArray();

    let narratifs = [];
    if (articles.length >= MIN_ARTICLES_NARRATIFS) {
      const liste = await demanderNarratifs(articles, Date.now() + BUDGET_NARRATIFS_MS);
      narratifs = liste.map((n, i) => ({
        id: `${date}_Narratif${i + 1}`,
        texte: n.texte,
        note: n.note
      }));
    }

    // Un seul document par jour ; un document déjà présent n'est jamais écrasé
    await database.collection('narratifs').updateOne(
      { _id: date },
      {
        $setOnInsert: {
          _id: date,
          jour: date,
          cree_le: new Date(),
          modele: MODELE,
          nb_articles: articles.length,
          classe: narratifs.length === 0, // rien à classer s'il n'y a pas de narratifs
          narratifs
        }
      },
      { upsert: true }
    );

    return { nombre: narratifs.length, erreur: null };
  } catch (e) {
    console.error('Narratifs non générés :', e.message);
    return { nombre: 0, erreur: e.message };
  }
}

// Classe un groupe d'articles dans les narratifs : renvoie une liste de nombres (0 = aucun narratif, 1 à N)
async function classerLot(lot, narratifs, fin) {
  const listeNarratifs = narratifs.map((n, i) => `${i + 1}. ${n.texte}`).join('\n');
  const lignes = lot
    .map((art, i) => {
      const titre = couper(art.titre_fr || art.titre, LONGUEUR_TITRE_CLASSEMENT);
      return `${i + 1}. ${titre} (${art.source || 'source inconnue'})`;
    })
    .join('\n');

  const prompt =
    "Tu es un analyste de veille médiatique. Voici les narratifs du jour, numérotés :\n" +
    listeNarratifs + "\n\n" +
    "Pour chacune des publications numérotées ci-dessous, indique le numéro du narratif auquel elle se rattache " +
    `(de 1 à ${narratifs.length}), ou 0 si elle ne se rattache à aucun de ces narratifs. ` +
    "Une publication se rattache à un narratif seulement si elle le raconte ou le reprend clairement. " +
    "Les titres peuvent être en français, en anglais, en roumain ou en russe. " +
    `Réponds uniquement par un tableau JSON de ${lot.length} nombres entiers, dans l'ordre des publications, ` +
    "par exemple [0,3,1]. Aucun autre texte.\n\n" +
    lignes;

  let reflexionBasse = true;
  let derniereErreur = null;

  for (let essai = 1; essai <= 2; essai++) {
    const reste = fin - Date.now();
    if (reste < 5000) break;

    try {
      const data = await appelGemini(prompt, Math.min(DELAI_CLASSEMENT_MS, reste), reflexionBasse, true);
      const parts =
        (data.candidates && data.candidates[0] && data.candidates[0].content &&
          data.candidates[0].content.parts) || [];
      const texte = parts.map((p) => p.text || '').join('');

      let liste;
      try {
        liste = JSON.parse(texte);
      } catch (e) {
        const extrait = texte.match(/\[[\s\S]*\]/);
        if (!extrait) throw new Error(`Réponse inattendue : ${texte.slice(0, 200)}`);
        liste = JSON.parse(extrait[0]);
      }

      if (!Array.isArray(liste) || liste.length !== lot.length ||
          !liste.every((n) => Number.isInteger(n) && n >= 0 && n <= narratifs.length)) {
        throw new Error(`Réponse inattendue : ${texte.slice(0, 200)}`);
      }
      return liste;
    } catch (e) {
      derniereErreur = e;
      if (e.statut === 400 && /think/i.test(e.message) && reflexionBasse) {
        reflexionBasse = false;
        continue;
      }
      if (!e.passager || essai === 2) break;
      await pause(2000);
    }
  }

  throw derniereErreur || new Error('Temps imparti épuisé avant la fin du classement');
}

// Classe tous les articles du jour dans les narratifs du jour (champ narratif), dans la collection
// du jour et dans la bibliothèque. Tout ou rien : si un lot échoue, rien n'est écrit et ce sera retenté.
async function classerArticles(database, date) {
  try {
    const docNarratifs = await database.collection('narratifs').findOne({ _id: date });
    const narratifs = (docNarratifs && docNarratifs.narratifs) || [];
    if (narratifs.length === 0) {
      await database.collection('narratifs').updateOne({ _id: date }, { $set: { classe: true } });
      return { nombre: 0, erreur: null };
    }

    const articles = await database
      .collection(`${date}_rssfiltreia`)
      .find({}, { projection: { titre: 1, titre_fr: 1, lien: 1, source: 1 } })
      .toArray();

    const lots = [];
    for (let i = 0; i < articles.length; i += TAILLE_LOT_CLASSEMENT) {
      lots.push(articles.slice(i, i + TAILLE_LOT_CLASSEMENT));
    }

    const fin = Date.now() + BUDGET_CLASSEMENT_MS;
    const reponses = await Promise.allSettled(lots.map((lot) => classerLot(lot, narratifs, fin)));

    const echec = reponses.find((r) => r.status === 'rejected');
    if (echec) {
      throw new Error(echec.reason && echec.reason.message ? echec.reason.message : String(echec.reason));
    }

    const operationsJour = [];
    const operationsBibliotheque = [];
    reponses.forEach((r, i) => {
      lots[i].forEach((art, k) => {
        const numero = r.value[k];
        const valeur = numero === 0 ? NARRATIF_AUTRE : narratifs[numero - 1].id;
        operationsJour.push({
          updateOne: { filter: { _id: art._id }, update: { $set: { narratif: valeur } } }
        });
        operationsBibliotheque.push({
          updateOne: {
            filter: { _id: versBibliotheque(art, date)._id },
            update: { $set: { narratif: valeur } }
          }
        });
      });
    });

    if (operationsJour.length > 0) {
      await database.collection(`${date}_rssfiltreia`).bulkWrite(operationsJour, { ordered: false });
      await database.collection('bibliotheque').bulkWrite(operationsBibliotheque, { ordered: false });
    }

    await database.collection('narratifs').updateOne(
      { _id: date },
      { $set: { classe: true, nb_classes: operationsJour.length, classe_le: new Date() } }
    );

    return { nombre: operationsJour.length, erreur: null };
  } catch (e) {
    console.error('Classement non fait :', e.message);
    return { nombre: 0, erreur: `classement des articles : ${e.message}` };
  }
}

module.exports = async (req, res) => {
  // Gestion CORS : seul le site de la Chouette est autorisé
  res.setHeader('Cache-Control', 'no-store');
  if (cors(req, res)) return;

  // Accès réservé : jeton de connexion obligatoire (cette route coûte de l'argent)
  if (!accesUtilisateur(req, res)) return;

  let database = null;
  let verrouPris = false;

  try {
    if (!geminiKey) {
      return res.status(500).json({ success: false, error: 'GEMINI_API_KEY manquante dans Vercel' });
    }

    database = await connectDB();

    // 1. État des 30 derniers jours (route etat, appelée avec le secret interne du serveur) :
    //    on cherche le jour le plus récent à traiter
    const reponseEtat = await fetch(`${BASE}/api/etat?jours=30`, {
      headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` }
    });
    const etat = await reponseEtat.json();
    if (!etat.success) {
      throw new Error('La route etat a échoué');
    }

    const aFaire = etat.jours.filter((j) => j.statut === 'a_traiter');
    const traitables = aFaire.filter((j) => j.etape === 'ia' || j.etape === 'resume');
    const bloques = aFaire.length - traitables.length; // jours qui attendent le filtre par mots clés

    if (traitables.length === 0) {
      // Plus rien à noter : on regarde si le jour le plus récent a fini ses narratifs
      const aFinir = await trouverJourAFinir(database, etat.jours);

      if (!aFinir) {
        return res.status(200).json({
          success: true,
          termine: true,
          jours_a_traiter: 0,
          jours_bloques: bloques,
          message: 'Base de donnée à jour'
        });
      }

      verrouPris = await prendreVerrou(database);
      if (!verrouPris) {
        return res.status(200).json({
          success: true,
          termine: false,
          occupe: true,
          jour: aFinir.date,
          message: 'Mise à jour déjà en cours'
        });
      }

      if (aFinir.phase === 'narratifs') {
        const rapport = await genererNarratifs(database, aFinir.date);
        // Si des narratifs ont été générés, un dernier appel classera les articles : on ne termine pas encore
        const suite = !rapport.erreur && rapport.nombre > 0;
        return res.status(200).json({
          success: true,
          termine: !suite,
          narratifs_a_generer: suite,
          jour: aFinir.date,
          narratifs_generes: rapport.nombre,
          erreur_narratifs: rapport.erreur,
          jours_a_traiter: 0,
          jours_bloques: bloques,
          message: suite ? 'Classement des articles à faire' : 'Base de donnée à jour'
        });
      }

      // Phase classement : chaque article du jour reçoit son narratif
      const classement = await classerArticles(database, aFinir.date);
      return res.status(200).json({
        success: true,
        termine: true,
        jour: aFinir.date,
        articles_classes: classement.nombre,
        erreur_narratifs: classement.erreur,
        jours_a_traiter: 0,
        jours_bloques: bloques,
        message: 'Base de donnée à jour'
      });
    }

    const jour = traitables[0]; // la route etat trie du plus récent au plus ancien

    // 2. Verrou : un seul visiteur travaille à la fois
    verrouPris = await prendreVerrou(database);
    if (!verrouPris) {
      return res.status(200).json({
        success: true,
        termine: false,
        occupe: true,
        jour: jour.date,
        message: 'Mise à jour déjà en cours'
      });
    }

    // 3. Articles retenus par les mots clés mais pas encore notés
    const retenus = await database.collection(`${jour.date}_rssfiltremotscles`).find({}).toArray();
    const dejaNotes = await database
      .collection(`${jour.date}_rssfiltreia`)
      .find({}, { projection: { lien: 1, titre: 1 } })
      .toArray();
    const dejaNotesCles = new Set(dejaNotes.map(cleArticle));
    const manquants = retenus.filter((art) => !dejaNotesCles.has(cleArticle(art)));
    const aNoter = manquants.slice(0, MAX_PAR_APPEL);

    // 4. Notation par lots, en parallèle
    const fin = Date.now() + BUDGET_TOTAL_MS;
    const lots = [];
    for (let i = 0; i < aNoter.length; i += TAILLE_LOT) {
      lots.push(aNoter.slice(i, i + TAILLE_LOT));
    }
    const reponses = await Promise.allSettled(lots.map((lot) => noterLot(lot, fin)));

    const resultats = [];
    let premiereErreur = null;
    reponses.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        lots[i].forEach((art, k) => {
          const { _id, ...reste } = art;
          resultats.push({ ...reste, favorable: r.value[k] });
        });
      } else if (!premiereErreur) {
        premiereErreur = r.reason && r.reason.message ? r.reason.message : String(r.reason);
      }
    });

    // Échec total : on le signale, sans rien enregistrer
    if (aNoter.length > 0 && resultats.length === 0) {
      return res.status(502).json({
        success: false,
        jour: jour.date,
        message: `Aucun article noté. Première erreur : ${premiereErreur}`
      });
    }

    // 5. Traduction en français des articles favorables et défavorables (hors français et anglais)
    const traduction = await ajouterTraductions(resultats, Date.now() + BUDGET_TRADUCTION_MS);

    // 6. Ajouter les notes (sans effacer les articles déjà notés), puis recalculer le résumé du jour
    if (resultats.length > 0) {
      await database.collection(`${jour.date}_rssfiltreia`).insertMany(resultats, { ordered: false });
    }

    // 6 bis. BIBLIOTHÈQUE : copie des articles notés dans la collection permanente.
    // Un seul exemplaire par article ; un échec ici ne bloque pas la mise à jour.
    let bibliothequeAjoutes = 0;
    let erreurBibliotheque = null;
    try {
      bibliothequeAjoutes = await copierDansBibliotheque(database, resultats, jour.date);
    } catch (e) {
      erreurBibliotheque = e.message;
      console.error('Bibliothèque non mise à jour :', e.message);
    }

    await calculerResume(database, jour.date);

    const restantJour = manquants.length - resultats.length;
    const joursRestants = traitables.length - (restantJour === 0 ? 1 : 0);

    // Quand tout est noté, un dernier appel génère les narratifs du jour : on ne termine pas encore
    return res.status(200).json({
      success: true,
      termine: false,
      narratifs_a_generer: joursRestants === 0,
      jour: jour.date,
      notes_ajoutes: resultats.length,
      traduits: traduction.traduits,
      erreur_traduction: traduction.erreur,
      bibliotheque_ajoutes: bibliothequeAjoutes,
      erreur_bibliotheque: erreurBibliotheque,
      restant_jour: restantJour,
      jours_a_traiter: joursRestants,
      jours_bloques: bloques,
      premiereErreur: premiereErreur
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, error: error.message });
  } finally {
    // Le verrou est toujours libéré, même en cas d'erreur
    if (verrouPris && database) {
      try {
        await libererVerrou(database);
      } catch (e) {
        console.error('Verrou non libéré :', e.message);
      }
    }
  }
};