// Pendler push-tjeneste
// Appen sender inn festet reise + varselsabonnement. Hvert minutt sjekker tjenesten
// sanntid hos Entur og sender «Gå nå» når avgang minus gangtid er nådd.
import { buildPushPayload } from '@block65/webcrypto-web-push';

const APP_ORIGIN = 'https://msoyland.github.io';
const APP_URL = 'https://msoyland.github.io/pendler/';
const JP = 'https://api.entur.io/journey-planner/v3/graphql';
const CLIENT = 'magnus-pendler';
const STOPS = { karlsrud: 'Karlsrud', lysaker: 'Lysaker' };

const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const norm = (s) => String(s || '').toLowerCase().replace(/\s*\(.*?\)/g, '').replace(/\s+(stasjon|t-bane|tog)$/, '').trim();
const hm = (d) => d.toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Oslo' });

function cors(req) {
  const o = req.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': o === APP_ORIGIN ? o : APP_ORIGIN,
    'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    Vary: 'Origin',
  };
}
const json = (req, body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors(req) } });

// VAPID-nøkler lages første gang og lagres i KV; offentlig del hentes av appen
async function vapid(env) {
  const v = await env.KV.get('vapid', 'json');
  if (v) return v;
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const raw = await crypto.subtle.exportKey('raw', kp.publicKey);
  const keys = { publicKey: b64u(raw), privateKey: jwk.d };
  await env.KV.put('vapid', JSON.stringify(keys));
  return keys;
}
// Oversikt over aktive festede reiser i én nøkkel. Cron leser bare denne (vanlig lesing),
// fordi «list» i KV er begrenset til 1000 per døgn på gratisplanen.
async function getIndex(env) { return (await env.KV.get('index', 'json')) || []; }
async function setIndex(env, keys) { await env.KV.put('index', JSON.stringify([...new Set(keys)])); }

async function keyFor(endpoint) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return 'pin:' + b64u(h).slice(0, 32);
}
function validSub(sub) {
  return sub && typeof sub.endpoint === 'string' && sub.endpoint.startsWith('https://') && sub.keys && sub.keys.p256dh && sub.keys.auth;
}
async function push(env, sub, msg) {
  const v = await vapid(env);
  const payload = await buildPushPayload(
    { data: JSON.stringify(msg), options: { ttl: 120, urgency: 'high', topic: 'gaa-naa' } },
    sub,
    { subject: APP_URL, publicKey: v.publicKey, privateKey: v.privateKey },
  );
  return fetch(sub.endpoint, payload);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    try {
      if (req.method === 'GET' && url.pathname === '/vapid') return json(req, { publicKey: (await vapid(env)).publicKey });

      if (req.method === 'POST' && url.pathname === '/pin') {
        const b = await req.json();
        if (!validSub(b.sub) || typeof b.id !== 'string' || b.id.length > 200 || !STOPS[b.from] || !/^\d{4}-\d\d-\d\d$/.test(b.date))
          return json(req, { error: 'ugyldig forespørsel' }, 400);
        const until = Math.min(Number(b.until) || 0, Date.now() + 4 * 3600e3);
        const rec = { sub: b.sub, id: b.id, date: b.date, from: b.from, walk: Math.max(0, Math.min(60, Number(b.walk) || 0)), until, sent: false };
        // Samme reise og gangtid sendt på nytt: behold «sendt», så du ikke får varselet to ganger
        const prev = await env.KV.get(await keyFor(b.sub.endpoint), 'json');
        if (prev && prev.sent && prev.id === rec.id && prev.walk === rec.walk) rec.sent = true;
        const ttl = Math.max(120, Math.round((until - Date.now()) / 1000) + 600);
        const key = await keyFor(b.sub.endpoint);
        await env.KV.put(key, JSON.stringify(rec), { expirationTtl: ttl });
        const idx = await getIndex(env);
        if (!idx.includes(key)) await setIndex(env, [...idx, key]);
        return json(req, { ok: true });
      }

      if (req.method === 'DELETE' && url.pathname === '/pin') {
        const b = await req.json();
        if (typeof b.endpoint !== 'string') return json(req, { error: 'mangler endpoint' }, 400);
        const key = await keyFor(b.endpoint);
        await env.KV.delete(key);
        const idx = await getIndex(env);
        if (idx.includes(key)) await setIndex(env, idx.filter((k) => k !== key));
        return json(req, { ok: true });
      }

      if (req.method === 'POST' && url.pathname === '/test') {
        const b = await req.json();
        if (!validSub(b.sub)) return json(req, { error: 'ugyldig abonnement' }, 400);
        const r = await push(env, b.sub, { title: 'Varsler er på', body: 'Du får «Gå nå» når du må gå for å rekke reisen du har festet.' });
        return json(req, { ok: r.ok, status: r.status });
      }

      if (req.method === 'GET' && url.pathname === '/') return json(req, { ok: true, service: 'pendler-push' });
      return json(req, { error: 'ukjent' }, 404);
    } catch (e) {
      return json(req, { error: String(e && e.message || e) }, 500);
    }
  },

  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env));
  },
};

const PQ = `query($id:String!,$date:Date){serviceJourney(id:$id){line{publicCode transportMode}
 estimatedCalls(date:$date){quay{stopPlace{name}} aimedDepartureTime expectedDepartureTime cancellation}}}`;

async function tick(env) {
  const now = Date.now();
  const idx = await getIndex(env); // én lesing per minutt når ingenting er festet
  if (!idx.length) return;
  const keep = [];
  for (const key of idx) {
    const rec = await env.KV.get(key, 'json');
    if (!rec) continue; // utløpt eller slettet: tas ut av oversikten
    if (rec.until < now) { await env.KV.delete(key); continue; }
    keep.push(key);
    if (rec.sent) continue;
    try { await check(env, key, rec, now); } catch (e) { console.log('feil for', key, e && e.message); }
  }
  if (keep.length !== idx.length) await setIndex(env, keep);
}

async function check(env, key, rec, now) {
  const r = await fetch(JP, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'ET-Client-Name': CLIENT },
    body: JSON.stringify({ query: PQ, variables: { id: rec.id, date: rec.date } }),
  });
  const d = await r.json();
  const sj = d && d.data && d.data.serviceJourney;
  if (!sj) return;
  const target = rec.from;
  const c = (sj.estimatedCalls || []).find((x) => { const n = norm(x.quay?.stopPlace?.name); return n === target || n.startsWith(target + ' '); });
  if (!c) return;
  const dep = new Date(c.expectedDepartureTime || c.aimedDepartureTime);
  const aim = new Date(c.aimedDepartureTime || c.expectedDepartureTime);
  const leaveAt = +dep - rec.walk * 60000;
  if (now < leaveAt - 30000) return; // ikke tid ennå
  const done = async () => { rec.sent = true; await env.KV.put(key, JSON.stringify(rec), { expirationTtl: 3600 }); };
  // For sent å rekke den, eller innstilt: ikke send «Gå nå»
  if (c.cancellation || now > leaveAt + 90000) return done();
  const late = Math.round((+dep - +aim) / 60000);
  const kind = sj.line?.transportMode === 'metro' ? 'T-bane' : 'Tog';
  const body = `${kind} ${sj.line?.publicCode || ''} fra ${STOPS[rec.from]} går ${hm(dep)}${late > 0 ? ` (+${late} min)` : ''}`;
  const res = await push(env, rec.sub, { title: 'Gå nå', body, tag: 'gaa-naa' });
  if (res.status === 404 || res.status === 410) { await env.KV.delete(key); return; }
  await done();
}
