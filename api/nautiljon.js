// api/nautiljon.js
// Fiche d'un manga Nautiljon (titre, synopsis, auteurs, genres, thèmes, volumes, statut, année, éditeur, mangas similaires),
// lue sur sa page publique. Nautiljon bloque parfois les requêtes de serveurs : on essaie EN MÊME TEMPS la page directe
// et le même contenu via le service « reader » r.jina.ai ; la première réponse lisible gagne. Cache CDN : 1 jour.
//
// Deux façons de l'appeler :
//   GET /api/nautiljon?url=https%3A%2F%2Fwww.nautiljon.com%2Fmangas%2Fone%2Bpiece.html[&debug=1]
//       → la fiche de ce lien
//   GET /api/nautiljon?q=One%20Piece[&alt=Titre%20fr|Autre%20titre]
//       → CHERCHE le manga par titre, prend la fiche qui correspond (titre identique, sinon seul résultat plausible)
//         et la renvoie avec « matched ». Si rien ne correspond clairement : { notFound:true, candidates:[…] }.
// Réponse : { url, title, native, synopsis, image, authors[], genres[], themes[], publisher, prepublication, year,
//     status, statusVO, volumes (VF sinon VO), volumesVO, similar:[{title,url}], extras:{...} }
// En cas d'échec : 502 { error, detail }. « debug=1 » ajoute les libellés lus, pour corriger la lecture si besoin.

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const decode = s => String(s || '')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n))
  .replace(/&apos;|&#0?39;/g, "'").replace(/&nbsp;/g, ' ');
const stripTags = x => decode(String(x || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).trim();

function toLines(html) {
  const t = decode(String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d|ul|ol|dt|dd|section|td|th|table|span)>/gi, '\n')
    .replace(/<[^>]+>/g, ''));
  return t.split('\n').map(l => l.replace(/[ \t\u00a0]+/g, ' ').trim()).filter(Boolean);
}

// Libellés connus (début de ligne, avec ou sans « : »)
const LABELS = [
  ['native',     /^(Titre (?:VO|original)|Titre japonais)\b\s*:?\s*/i],
  ['altTitles',  /^(Titres? (?:alternatifs?|VF|français|anglais))\b\s*:?\s*/i],
  ['authors',    /^(Auteurs?|Scénaristes?|Dessinateurs?|Mangakas?|Créateurs?)\b\s*:?\s*/i],
  ['genres',     /^Genres?\b\s*:?\s*/i],
  ['themes',     /^Thèmes?\b\s*:?\s*/i],
  ['publisher',  /^[ÉE]diteurs?(?: VF| VO)?\b\s*:?\s*/i],
  ['prepub',     /^Pr[ée]publication\b\s*:?\s*/i],
  ['year',       /^Ann[ée]e(?: VO| VF| de (?:parution|sortie))?\b\s*:?\s*/i],
  ['editionVO',  /^[ÉE]dition VO\b\s*:?\s*/i],
  ['editionVF',  /^[ÉE]dition VF\b\s*:?\s*/i],
  ['price',      /^Prix\b\s*:?\s*/i],
  ['translator', /^Traducteurs?\b\s*:?\s*/i],
  ['group',      /^(Groupe|Univers)\b\s*:?\s*/i],
  ['awards',     /^Awards?\b\s*:?\s*/i],
  ['origin',     /^Origine\b\s*:?\s*/i],
  ['type',       /^Type\b\s*:?\s*/i],
  ['synopsisHdr',/^Synopsis\b\s*:?\s*/i]
];
const labelOf = line => { for (const [k, re] of LABELS) { const m = line.match(re); if (m) return { key: k, rest: line.slice(m[0].length).trim() }; } return null; };
const splitList = s => String(s || '').split(/\s*(?:,|;|\/|·|\||\bet\b)\s*/i).map(x => x.trim()).filter(x => x && x.length < 60);

function statusOf(txt) {
  const t = String(txt || '');
  if (/abandonn/i.test(t)) return 'Discontinued';
  if (/en pause|hiatus/i.test(t)) return 'On Hiatus';
  if (/termin|fini|complet/i.test(t)) return 'Finished';
  if (/en cours/i.test(t)) return 'Publishing';
  if (/à paraître|a paraitre|prochainement/i.test(t)) return 'Not yet published';
  return '';
}

function parseManga(html, url, label) {
  const og = p => (html.match(new RegExp('<meta[^>]*property="og:' + p + '"[^>]*content="([^"]*)"', 'i')) || html.match(new RegExp('<meta[^>]*content="([^"]*)"[^>]*property="og:' + p + '"', 'i')) || [])[1];
  let title = stripTags((html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i) || [])[1] || '') || decode(og('title') || '');
  title = title.replace(/\s*[-–|]\s*(Nautiljon|Manga|Mangas|Fiche).*$/i, '').trim();
  const head = (html.match(/<title>([^<]{0,100})/i) || [])[1] || '';
  if (!title || /just a moment|access denied|attention required|vérification/i.test(head + ' ' + title)) {
    throw new Error(`${label}: contenu reçu (${html.length} caractères, titre « ${String(head).trim()} ») mais pas une fiche manga`);
  }
  const lines = toLines(html);
  const found = {}; const seenLabels = [];
  for (let i = 0; i < lines.length; i++) {
    const lab = labelOf(lines[i]);
    if (!lab || found[lab.key] !== undefined) continue;
    let val = lab.rest;
    const vals = val ? [val] : [];
    // valeur sur les lignes suivantes (jusqu'au libellé suivant), 3 lignes max
    for (let j = i + 1; j < lines.length && j <= i + 3; j++) {
      if (labelOf(lines[j]) || lines[j].length > 200) break;
      vals.push(lines[j]);
      if (vals.length >= (lab.key === 'native' ? 2 : 3)) break;
    }
    found[lab.key] = vals.join(' | ');
    seenLabels.push(lab.key + '=' + found[lab.key].slice(0, 60));
  }

  // Titre original : on prend la ligne en caractères japonais si elle existe
  let native = '';
  const nat = (found.native || '').split(' | ').find(x => /[\u3040-\u30ff\u3400-\u9fff]/.test(x));
  if (nat) native = nat.trim();

  // Auteurs / genres / thèmes : listes
  const authors = splitList(found.authors).slice(0, 6);
  const clean = arr => arr.filter(x => !/^(aucun|inconnu|non précisé|\?)$/i.test(x));
  let genres = clean(splitList((found.genres || '').replace(/\s\|\s/g, ', ')));
  let themes = clean(splitList((found.themes || '').replace(/\s\|\s/g, ', ')));
  // Si Nautiljon colle les genres sans séparateur, les liens de la page les donnent un par un
  const linksAfter = (labelRe) => {
    const m = html.match(labelRe); if (!m) return [];
    const seg = html.slice(m.index, m.index + 900);
    const out = []; const re = /<a\b[^>]*>([\s\S]*?)<\/a>/gi; let a;
    while ((a = re.exec(seg))) { const t = stripTags(a[1]); if (t && t.length < 40 && !out.includes(t)) out.push(t); if (out.length >= 12) break; }
    return out;
  };
  if (genres.length === 1 && /\s/.test(genres[0])) { const l = linksAfter(/>\s*Genres?\s*:?\s*</i); if (l.length) genres = l; }
  if (themes.length === 1 && /\s/.test(themes[0])) { const l = linksAfter(/>\s*Thèmes?\s*:?\s*</i); if (l.length) themes = l; }

  // Volumes (VF d'abord, sinon VO), statut, année
  const allText = lines.join(' \n ');
  const volOf = s => { const m = String(s || '').match(/(\d[\d\s]*)\s*volumes?/i); return m ? parseInt(m[1].replace(/\s/g, ''), 10) : null; };
  const vf = volOf(found.editionVF) ?? volOf((allText.match(/[ÉE]dition VF[^\n]{0,80}/i) || [])[0]);
  const vo = volOf(found.editionVO) ?? volOf((allText.match(/[ÉE]dition VO[^\n]{0,80}/i) || [])[0]);
  const statusVO = statusOf(found.editionVO) || statusOf((allText.match(/[ÉE]dition VO[^\n]{0,80}/i) || [])[0]);
  const status = statusOf(found.editionVF) || statusVO || statusOf((allText.match(/(?:Statut|Série)[^\n]{0,40}/i) || [])[0]);
  const ym = String(found.year || found.editionVO || '').match(/(19|20)\d{2}/);
  const year = ym ? +ym[0] : null;

  // Synopsis : bloc balisé « description », sinon le plus long paragraphe de la page
  let synopsis = stripTags((html.match(/<[^>]*itemprop="description"[^>]*>([\s\S]*?)<\/(?:div|p|span)>/i) || [])[1] || '');
  if (!synopsis || synopsis.length < 60) {
    const stop = /^(Aucune critique|Critiques?\b|Commentaires?|Univers de|Cette fiche est rédigée|Mangas? similaires|Si vous avez aimé)/i;
    let best = '', cur = [];
    const flush = () => { const t = cur.join('\n'); if (t.length > best.length) best = t; cur = []; };
    for (const l of lines) {
      if (stop.test(l)) { flush(); break; }
      if (!labelOf(l) && l.length >= 70) cur.push(l); else if (cur.length) flush();
    }
    flush();
    if (best.length > synopsis.length) synopsis = best;
  }
  if (!synopsis) synopsis = decode(og('description') || '');
  synopsis = synopsis.replace(/\s*Cette fiche est rédigée par les membres de Nautiljon.*$/is, '').trim().slice(0, 4000);

  // Image
  let image = og('image') || '';
  if (image && image.startsWith('/')) image = 'https://www.nautiljon.com' + image;

  // Mangas similaires : liens de fiches manga qui suivent un titre « similaires / si vous avez aimé / recommandations »
  const similar = [];
  const sm = html.match(/(mangas?\s+similaires|séries?\s+similaires|si vous avez aimé|vous aimerez|recommandations?)/i);
  if (sm) {
    const seg = html.slice(sm.index, sm.index + 6000);
    const re = /<a\b[^>]*href="((?:https?:\/\/www\.nautiljon\.com)?\/mangas\/[^"#?]+\.html)"[^>]*>([\s\S]*?)<\/a>/gi; let a;
    const seen = new Set();
    while ((a = re.exec(seg))) {
      const href = a[1].startsWith('/') ? 'https://www.nautiljon.com' + a[1] : a[1];
      let t = stripTags(a[2]) || decode((a[2].match(/alt="([^"]*)"/i) || [])[1] || '');
      if (!t || seen.has(href) || href === url) continue;
      seen.add(href); similar.push({ title: t.slice(0, 120), url: href });
      if (similar.length >= 12) break;
    }
  }

  const extras = {};
  ['prepub', 'price', 'translator', 'group', 'awards', 'origin'].forEach(k => { if (found[k]) extras[k] = found[k].split(' | ')[0].slice(0, 160); });
  return {
    url, title, native, synopsis, image, authors, genres, themes,
    publisher: (found.publisher || '').split(' | ')[0].slice(0, 120),
    prepublication: (found.prepub || '').split(' | ')[0].slice(0, 120),
    year, status, statusVO, volumes: vf ?? vo ?? null, volumesVO: vo ?? null, similar, extras,
    _labels: seenLabels.slice(0, 30)
  };
}

async function get(url, headers, ms, label) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  let r;
  try { r = await fetch(url, { headers, signal: c.signal, redirect: 'follow' }); }
  catch (e) { throw new Error(`${label}: ${e && e.name === 'AbortError' ? 'délai dépassé' : 'connexion impossible'}`); }
  finally { clearTimeout(t); }
  if (!r.ok) throw new Error(`${label}: HTTP ${r.status}`);
  return await r.text();
}

// ── Recherche par titre ──
const norm = x => String(x || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/g, ' ').trim();
function parseSearch(html) {
  const out = [], seen = new Set();
  const re = /<a\b[^>]*href="((?:https?:\/\/www\.nautiljon\.com)?\/mangas\/[^"\/#?]+\.html)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = m[1].startsWith('/') ? 'https://www.nautiljon.com' + m[1] : m[1];
    const t = stripTags(m[2]) || decode((m[2].match(/alt="([^"]*)"/i) || [])[1] || '');
    if (!t || seen.has(href)) continue;
    seen.add(href); out.push({ title: t.slice(0, 140), url: href });
    if (out.length >= 25) break;
  }
  return out;
}
function pickMatch(results, wanted) {
  const w = wanted.map(norm).filter(Boolean);
  const scored = results.map((r, i) => {
    const n = norm(r.title); let sc = 0;
    for (const c of w) {
      if (n === c) sc = Math.max(sc, 100);
      else if (n.startsWith(c + ' ') || c.startsWith(n + ' ')) sc = Math.max(sc, Math.min(n.length, c.length) / Math.max(n.length, c.length) >= 0.7 ? 75 : 0);
    }
    return { ...r, score: sc, rank: i };
  });
  const exact = scored.filter(r => r.score === 100);
  if (exact.length === 1) return { hit: exact[0], candidates: scored.slice(0, 5) };
  if (exact.length > 1) return { hit: exact[0], candidates: scored.slice(0, 5), ambiguous: true };
  const close = scored.filter(r => r.score >= 75);
  if (close.length === 1 && close[0].rank === 0) return { hit: close[0], candidates: scored.slice(0, 5) };
  return { hit: null, candidates: scored.slice(0, 5) };
}

async function fetchFiche(page) {
  const direct = async () => parseManga(await get(page, { 'User-Agent': CHROME, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'fr-FR,fr;q=0.9', 'Referer': 'https://www.nautiljon.com/' }, 6000, 'direct'), page, 'direct');
  const reader = async () => parseManga(await get('https://r.jina.ai/' + page, { 'Accept': 'text/html', 'X-Return-Format': 'html', 'X-Timeout': '8' }, 9500, 'reader'), page, 'reader');
  return Promise.any([direct(), reader()]);
}
async function fetchSearch(q) {
  const page = 'https://www.nautiljon.com/mangas/?q=' + encodeURIComponent(q);
  const ok = (html, label) => { const r = parseSearch(html); if (!r.length && !/nautiljon/i.test(html.slice(0, 4000))) throw new Error(label + ': page de recherche illisible'); return r; };
  const direct = async () => ok(await get(page, { 'User-Agent': CHROME, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'fr-FR,fr;q=0.9', 'Referer': 'https://www.nautiljon.com/' }, 6000, 'direct'), 'direct');
  const reader = async () => ok(await get('https://r.jina.ai/' + page, { 'Accept': 'text/html', 'X-Return-Format': 'html', 'X-Timeout': '8' }, 9500, 'reader'), 'reader');
  return Promise.any([direct(), reader()]);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }
  const fail = e => { const detail = (e && e.errors ? e.errors : [e]).map(x => x.message).join(' | '); res.status(502).json({ error: 'Nautiljon indisponible pour le moment.', detail }); };

  // ── Mode « recherche par titre » ──
  const q = String(req.query.q || '').trim();
  if (q) {
    if (q.length > 120) { res.status(400).json({ error: 'Titre trop long.' }); return; }
    const alts = String(req.query.alt || '').split('|').map(x => x.trim()).filter(Boolean).slice(0, 5);
    try {
      let results = await fetchSearch(q);
      let pick = pickMatch(results, [q, ...alts]);
      // 2e essai avec un autre titre si le premier ne donne rien de clair
      if (!pick.hit && alts.length) { try { const r2 = await fetchSearch(alts[0]); const p2 = pickMatch(r2, [q, ...alts]); if (p2.hit) pick = p2; } catch (e) {} }
      res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
      if (!pick.hit) { res.status(200).json({ notFound: true, query: q, candidates: pick.candidates.map(c => ({ title: c.title, url: c.url })) }); return; }
      const out = await fetchFiche(pick.hit.url);
      delete out._labels;
      out.matched = { title: pick.hit.title, url: pick.hit.url, score: pick.hit.score, ambiguous: !!pick.ambiguous };
      res.status(200).json(out);
    } catch (e) { fail(e); }
    return;
  }

  // ── Mode « lien d'une fiche » ──
  let target;
  try { target = new URL(String(req.query.url || '')); } catch (e) { res.status(400).json({ error: 'Lien invalide (ou titre « q » manquant).' }); return; }
  if (!/^(www\.)?nautiljon\.com$/i.test(target.hostname) || !/^\/mangas\/[^/]+/i.test(target.pathname) || !/^https?:$/.test(target.protocol)) {
    res.status(400).json({ error: 'Attendu : un lien de fiche manga Nautiljon (https://www.nautiljon.com/mangas/….html).' }); return;
  }
  target.protocol = 'https:'; target.hash = '';
  try {
    const out = await fetchFiche(target.toString());
    if (!req.query.debug) delete out._labels;
    res.setHeader('Cache-Control', 's-maxage=86400, stale-while-revalidate=604800');
    res.status(200).json(out);
  } catch (e) { fail(e); }
}
