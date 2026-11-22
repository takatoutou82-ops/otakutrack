// api/mangacollec.js
// Relais LECTURE SEULE vers l'API (non officielle) de MangaCollec, pour OtakuTrack.
//
// Comme le site mangacollec.com pour un visiteur non connecté : session anonyme
// (POST /session/app {client:"web"}) → jeton valable 1 h → appels GET avec ce jeton.
// Aucun compte, aucun identifiant, aucun secret.
//
// Utilisation depuis le front :
//   /api/mangacollec?path=planning&month=2026-10
//   /api/mangacollec?path=publishers
//   /api/mangacollec?path=series&id=<uuid>      → une série (éditions, tomes, coffrets…)
//   /api/mangacollec?path=series                → liste de toutes les séries (pour la recherche par titre)
//   /api/mangacollec?path=editions&id=<uuid>    → une édition
//   /api/mangacollec?path=diag                  → DIAGNOSTIC : teste la session puis le planning et dit exactement où ça bloque
//
// Réponses mises en cache par le CDN Vercel pour ne pas solliciter MangaCollec inutilement.
// Non officiel : si MangaCollec change son API, le relais renvoie une erreur propre (502).

const API = 'https://api.mangacollec.com';
const UA = 'OtakuTrack-personal-relay/1.1 (usage personnel, cache actif)';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let _token = null;
let _tokenExp = 0;

async function fetchTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 9000);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(t); }
}

async function getToken(force) {
  const now = Date.now();
  if (!force && _token && now < _tokenExp) return _token;
  const r = await fetchTimeout(API + '/session/app', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': UA },
    body: JSON.stringify({ client: 'web' })
  });
  if (!r.ok) throw new Error('session/app HTTP ' + r.status);
  const d = await r.json();
  if (!d || !d.access_token) throw new Error('session/app : pas de jeton');
  _token = d.access_token;
  _tokenExp = now + Math.max(60, (Number(d.expires_in) || 3600) - 300) * 1000;
  return _token;
}

function callApi(path, token, ms) {
  return fetchTimeout(API + path, {
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json', 'User-Agent': UA }
  }, ms || 15000);
}

// Décrit une erreur réseau en français (pour que le site puisse afficher la vraie cause)
function why(e) {
  if (e && e.name === 'AbortError') return 'délai dépassé (MangaCollec ne répond pas à temps)';
  const c = e && e.cause && (e.cause.code || e.cause.message);
  return String((e && e.message) || e).slice(0, 160) + (c ? ' [' + String(c).slice(0, 80) + ']' : '');
}
const clip = (t) => String(t || '').replace(/\s+/g, ' ').slice(0, 160);

// Diagnostic : exécute les 2 étapes (session anonyme, puis planning du mois) avec temps et statut de chacune.
// Rien de secret n'est renvoyé (ni jeton, ni contenu du planning). Délais volontairement courts (< 10 s au total,
// la limite d'une fonction Vercel gratuite) pour obtenir une réponse claire au lieu d'une coupure muette.
async function diagnose() {
  const out = { api: API, at: new Date().toISOString(), steps: [] };
  let token = null;
  const step = async (name, fn) => {
    const t0 = Date.now();
    try { out.steps.push(Object.assign({ step: name, ok: true }, await fn(), { ms: Date.now() - t0 })); return true; }
    catch (e) { out.steps.push({ step: name, ok: false, ms: Date.now() - t0, erreur: why(e) }); return false; }
  };
  await step('1. session anonyme (POST /session/app)', async () => {
    const r = await fetchTimeout(API + '/session/app', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', 'User-Agent': UA },
      body: JSON.stringify({ client: 'web' })
    }, 4000);
    const txt = await r.text();
    if (!r.ok) throw new Error('HTTP ' + r.status + ' — ' + clip(txt));
    let d; try { d = JSON.parse(txt); } catch (e) { throw new Error('réponse non JSON — ' + clip(txt)); }
    if (!d || !d.access_token) throw new Error('pas de jeton dans la réponse (champs reçus : ' + Object.keys(d || {}).join(', ') + ')');
    token = d.access_token;
    return { http: r.status, jeton: 'reçu' };
  });
  if (token) {
    const month = new Date().toISOString().slice(0, 7);
    await step('2. planning du mois (GET /v2/planning?month=' + month + ')', async () => {
      const r = await callApi('/v2/planning?month=' + month, token, 5000);
      const txt = await r.text();
      if (!r.ok) throw new Error('HTTP ' + r.status + ' — ' + clip(txt));
      let d; try { d = JSON.parse(txt); } catch (e) { throw new Error('réponse non JSON — ' + clip(txt)); }
      return { http: r.status, octets: txt.length, sorties: Array.isArray(d && d.volumes) ? d.volumes.length : 'champ « volumes » absent (champs : ' + Object.keys(d || {}).slice(0, 10).join(', ') + ')' };
    });
  }
  out.verdict = out.steps.every(s => s.ok) ? 'Tout fonctionne côté relais.' : 'Bloqué à : ' + out.steps.find(s => !s.ok).step;
  return out;
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') { res.status(204).end(); return; }

  const { path, month, id } = req.query;

  if (path === 'diag') {
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(await diagnose());
    return;
  }

  // Liste blanche stricte
  let target, cache;
  if (path === 'planning') {
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
      res.status(400).json({ error: 'Paramètre "month" invalide. Attendu : AAAA-MM' });
      return;
    }
    target = '/v2/planning?month=' + month;
    cache = 's-maxage=3600, stale-while-revalidate=86400';
  } else if (path === 'publishers') {
    target = '/v2/publishers';
    cache = 's-maxage=86400, stale-while-revalidate=604800';
  } else if (path === 'series' || path === 'editions') {
    if (id === undefined) {
      if (path !== 'series') { res.status(400).json({ error: 'Paramètre "id" requis' }); return; }
      target = '/v2/series';                                          // liste complète (recherche par titre)
      cache = 's-maxage=86400, stale-while-revalidate=604800';
    } else {
      if (typeof id !== 'string' || !UUID_RE.test(id)) { res.status(400).json({ error: 'Paramètre "id" invalide (UUID attendu)' }); return; }
      target = '/v2/' + path + '/' + id.toLowerCase();
      cache = 's-maxage=21600, stale-while-revalidate=604800';        // 6 h frais, 7 j de secours
    }
  } else {
    res.status(400).json({ error: 'Paramètre "path" invalide. Attendu : planning | publishers | series | editions' });
    return;
  }

  try {
    let token = await getToken(false);
    let r = await callApi(target, token);
    if (r.status === 401) { token = await getToken(true); r = await callApi(target, token); }
    if (!r.ok) { res.status(502).json({ error: 'MangaCollec a répondu HTTP ' + r.status, detail: clip(await r.text()) }); return; }
    const data = await r.json();
    res.setHeader('Cache-Control', cache);
    res.status(200).json(data);
  } catch (e) {
    res.status(502).json({ error: 'Impossible de contacter MangaCollec pour le moment.', detail: why(e) });
  }
}
