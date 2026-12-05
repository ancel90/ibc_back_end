const { MongoClient } = require('mongodb');
const { accesUtilisateur, cors } = require('../lib/securite');

const uri = process.env.MONGODB_URI;
let cachedDb = null;

const NARRATIF_AUTRE = 'Narratif Autre';

async function connectDB() {
  if (cachedDb) return cachedDb;
  const client = new MongoClient(uri);
  await client.connect();
  cachedDb = client.db('ibc_db');
  return cachedDb;
}

// Données du graphique : liens narratif -> média du jour, entités et liens du fichier OSINTracker
async function construireGraphe(database, articles) {
  // Nom d'affichage d'un média -> clé de la collection sources (identique à l'identifiant OSINTracker)
  const sources = await database
    .collection('sources')
    .find({}, { projection: { _id: 0, cle: 1, nom: 1 } })
    .toArray();
  const cleParNom = new Map();
  for (const s of sources) {
    if (s.nom) cleParNom.set(s.nom, s.cle);
  }

  // Seuls les articles favorables ou défavorables, rattachés à un vrai narratif
  const liens = new Map();
  const nonReconnus = new Set();
  for (const a of articles) {
    if (a.favorable !== 1 && a.favorable !== -1) continue;
    if (!a.narratif || a.narratif === NARRATIF_AUTRE) continue;

    const media = cleParNom.get(a.source);
    if (!media) {
      nonReconnus.add(a.source || 'source inconnue');
      continue;
    }

    const cle = `${a.narratif}|${media}`;
    if (!liens.has(cle)) {
      liens.set(cle, { narratif: a.narratif, media, favorables: 0, defavorables: 0 });
    }
    const lien = liens.get(cle);
    if (a.favorable === 1) lien.favorables++;
    else lien.defavorables++;
  }

  // Entités et liens du fichier OSINTracker (un seul document dans la collection Chouette_moyenne)
  const osint = await database.collection('Chouette_moyenne').findOne({});
  const entites = ((osint && osint.entities) || []).map((e) => ({
    id: e.id,
    nom: e.value,
    pays: e.countryCode || null
  }));
  const relations = ((osint && osint.relations) || []).map((r) => ({
    parent: r.originId,
    enfant: r.targetId
  }));

  return {
    liens: Array.from(liens.values()),
    entites,
    relations,
    non_reconnus: Array.from(nonReconnus)
  };
}

module.exports = async (req, res) => {
  // Gestion CORS : seul le site de la Chouette est autorisé
  res.setHeader('Cache-Control', 'no-store');
  if (cors(req, res)) return;

  // Accès réservé : jeton de connexion obligatoire
  if (!accesUtilisateur(req, res)) return;

  try {
    const database = await connectDB();

    // Date demandée (aaaammjj) ; par défaut, le jour du résumé le plus récent
    let date = req.query && req.query.date;
    if (date && !/^\d{8}$/.test(date)) {
      return res.status(400).json({ success: false, error: 'Date invalide (format aaaammjj)' });
    }
    if (!date) {
      const dernier = await database
        .collection('resumes')
        .find({})
        .sort({ _id: -1 })
        .limit(1)
        .toArray();
      if (dernier.length === 0) {
        return res.status(200).json({
          success: true,
          date: null,
          favorables: [],
          defavorables: [],
          narratifs: [],
          graphe: { liens: [], entites: [], relations: [], non_reconnus: [] }
        });
      }
      date = dernier[0]._id;
    }

    // Articles notés par l'IA pour ce jour
    const articles = await database
      .collection(`${date}_rssfiltreia`)
      .find({}, { projection: { _id: 0 } })
      .toArray();

    // Narratifs du jour (revue de presse), avec le nombre d'articles rattachés à chacun
    const docNarratifs = await database
      .collection('narratifs')
      .findOne({ _id: String(date) });

    const narratifs = ((docNarratifs && docNarratifs.narratifs) || []).map((n) => ({
      id: n.id,
      texte: n.texte,
      note: n.note,
      nb_articles: articles.filter((a) => a.narratif === n.id).length
    }));

    // Données du graphique relationnel
    const graphe = await construireGraphe(database, articles);

    return res.status(200).json({
      success: true,
      date,
      favorables: articles.filter(a => a.favorable === 1),
      defavorables: articles.filter(a => a.favorable === -1),
      narratifs,
      graphe
    });

  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, error: error.message });
  }
};