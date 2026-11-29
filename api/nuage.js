const { MongoClient } = require('mongodb');
const { accesUtilisateur, cors } = require('../lib/securite');

const uri = process.env.MONGODB_URI;
let cachedDb = null;

// Nombre de caractères du texte de chaque article envoyés au site
const LONGUEUR_TEXTE = 400;

// Tendance d'un ou plusieurs mots : nombre de jours, nombre de mots et longueur d'un mot
const NB_JOURS_TENDANCE = 30;
const MAX_MOTS_TENDANCE = 10;
const LONGUEUR_MOT_MAX = 40;

async function connectDB() {
  if (cachedDb) return cachedDb;
  const client = new MongoClient(uri);
  await client.connect();
  cachedDb = client.db('ibc_db');
  return cachedDb;
}

// Date (aaaammjj) du jour qui vient de finir, à l'heure de Paris
function dateJourFini() {
  const aujourdhui = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date()); // ex : 2026-11-16
  const [annee, mois, jour] = aujourdhui.split('-').map(Number);
  const veille = new Date(Date.UTC(annee, mois - 1, jour - 1));
  return veille.toISOString().slice(0, 10).replace(/-/g, '');
}

// Liste des n derniers jours terminés (aaaammjj), du plus récent au plus ancien
function listeJours(n) {
  const fini = dateJourFini();
  const annee = Number(fini.slice(0, 4));
  const mois = Number(fini.slice(4, 6));
  const jour = Number(fini.slice(6, 8));
  const jours = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(annee, mois - 1, jour - i));
    jours.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
  }
  return jours;
}

// Raccourcit un texte trop long
function couper(texte, max) {
  const t = String(texte || '').trim();
  return t.length > max ? t.slice(0, max).trimEnd() + '…' : t;
}

// Minuscules et sans accents : "Armée" -> "armee" (même règle que dans le nuage du site)
function normaliser(texte) {
  return String(texte || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

// Découpe un texte en mots (lettres et chiffres), sans les adresses internet (même règle que le site)
function extraireMots(texte) {
  const sansLiens = String(texte || '').replace(/https?:\/\/\S+/gi, ' ');
  return sansLiens.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

// Tendance sur 30 jours : pour chaque jour, nombre d'articles de la bibliothèque (donc notés)
// qui contiennent tous les mots (mode et) ou au moins un des mots (mode ou),
// répartis en favorables, neutres et défavorables.
async function tendance(database, req, res) {
  const mode = req.query.mode === 'ou' ? 'ou' : 'et';

  const mots = [
    ...new Set(
      String(req.query.tendance || '')
        .split(',')
        .map((m) => normaliser(m).trim())
        .filter((m) => m && m.length <= LONGUEUR_MOT_MAX && /^[\p{L}\p{N}]+$/u.test(m))
    )
  ].slice(0, MAX_MOTS_TENDANCE);

  if (mots.length === 0) {
    return res.status(400).json({ success: false, error: 'Aucun mot valide pour la tendance' });
  }

  // Du plus ancien au plus récent, comme le graphique
  const jours = listeJours(NB_JOURS_TENDANCE).reverse();
  const rang = new Map(jours.map((j, i) => [j, i]));

  const docs = await database
    .collection('bibliotheque')
    .find(
      { genre: 'article', jour: { $in: jours } },
      { projection: { _id: 0, jour: 1, favorable: 1, titre: 1, texte: 1 } }
    )
    .toArray();

  const favorables = jours.map(() => 0);
  const neutres = jours.map(() => 0);
  const defavorables = jours.map(() => 0);

  for (const d of docs) {
    const i = rang.get(d.jour);
    if (i === undefined) continue;
    if (![-1, 0, 1].includes(d.favorable)) continue;

    // Mêmes mots que dans le nuage : titre et début du texte
    const dansArticle = new Set(
      extraireMots(`${d.titre || ''} ${String(d.texte || '').slice(0, LONGUEUR_TEXTE)}`).map(normaliser)
    );
    const correspond = mode === 'ou'
      ? mots.some((m) => dansArticle.has(m))
      : mots.every((m) => dansArticle.has(m));
    if (!correspond) continue;

    if (d.favorable === 1) favorables[i]++;
    else if (d.favorable === -1) defavorables[i]++;
    else neutres[i]++;
  }

  const total = [...favorables, ...neutres, ...defavorables].reduce((a, b) => a + b, 0);

  return res.status(200).json({
    success: true,
    mode,
    mots,
    jours,
    favorables,
    neutres,
    defavorables,
    total
  });
}

module.exports = async (req, res) => {
  // Réponse gardée 10 minutes dans le navigateur du visiteur seulement (jamais dans un cache partagé,
  // sinon la connexion serait contournée)
  res.setHeader('Cache-Control', 'private, max-age=600');

  // Gestion CORS : seul le site de la Chouette est autorisé
  if (cors(req, res)) return;

  // Accès réservé : jeton de connexion obligatoire
  if (!accesUtilisateur(req, res)) return;

  try {
    const database = await connectDB();

    // Tendance d'un ou plusieurs mots (graphique sous le nuage)
    if (req.query.tendance) {
      return await tendance(database, req, res);
    }

    // Nombre de jours demandés (7 par défaut, 14 au maximum)
    const n = Math.min(Math.max(parseInt(req.query.jours, 10) || 7, 1), 14);

    const jours = listeJours(n);

    const collections = await database.listCollections({}, { nameOnly: true }).toArray();
    const noms = new Set(collections.map((c) => c.name));

    // Articles retenus par le filtre de mots clés, jour par jour (champs utiles seulement)
    const listes = await Promise.all(
      jours.map(async (date) => {
        const nom = `${date}_rssfiltremotscles`;
        if (!noms.has(nom)) return [];
        const docs = await database
          .collection(nom)
          .find({}, {
            projection: { _id: 0, titre: 1, article: 1, lien: 1, source: 1, pays: 1, type: 1, publie_le: 1 }
          })
          .toArray();
        return docs.map((d) => ({
          date,
          titre: d.titre || '',
          texte: couper(d.article, LONGUEUR_TEXTE),
          lien: d.lien || '',
          source: d.source || '',
          pays: d.pays || '',
          type: d.type || '',
          publie_le: d.publie_le || ''
        }));
      })
    );

    // Chaque article une seule fois (même lien), les plus récents d'abord
    const vus = new Set();
    const articles = [];
    for (const liste of listes) {
      for (const a of liste) {
        const cle = a.lien || `${a.source}|${a.titre}`;
        if (vus.has(cle)) continue;
        vus.add(cle);
        articles.push(a);
      }
    }
    articles.sort((a, b) => String(b.publie_le).localeCompare(String(a.publie_le)));

    // Mots à ne pas retenir dans le nuage
    const doc = await database.collection('mots_ignores').findOne({});
    const motsIgnores = doc && Array.isArray(doc.mots) ? doc.mots : [];

    return res.status(200).json({
      success: true,
      nombre_articles: articles.length,
      nombre_mots_ignores: motsIgnores.length,
      jours,
      articles,
      mots_ignores: motsIgnores
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, error: error.message });
  }
};