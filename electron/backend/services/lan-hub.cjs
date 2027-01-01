'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { newUuid, generateSecureToken, sha256Hex, businessDateWithCutoff, unixNow } = require('../utils.cjs');
const { signLanChallenge } = require('../lease.cjs');
const {
  PROTOCOL_VERSION,
  MIN_LAN_PROTOCOL_VERSION,
  PROTOCOL_HEADER,
  MIN_PROTOCOL_HEADER,
  APP_VERSION_HEADER,
  CLIENT_KIND_HEADER,
  IDEMPOTENCY_KEY_HEADER,
  TERMINAL_CAPABILITIES,
  checkLanProtocolCompat,
} = require('../protocol.cjs');
const { jsonErr } = require('../error.cjs');

const LAN_MAX_BODY_BYTES = 256 * 1024;
const PAIR_REQUEST_TTL_SECS = 120;
const PAIR_MAX_PENDING = 10;
const PAIR_MAX_PER_IP = 3;

const MASTER_ONLY_ROUTES = new Set([
  '/local/sync',
  '/local/outbox',
  '/local/outbox/flush',
  '/local/backup',
  '/local/unlink',
  '/local/shutdown',
]);

class PendingLanRequests {
  constructor() {
    this.map = new Map();
  }

  _prune(nowTs) {
    for (const [k, e] of this.map.entries()) {
      if (e.expires_at <= nowTs) this.map.delete(k);
    }
  }

  create(deviceName, appVersion, protocolVersion, ip, nowTs) {
    this._prune(nowTs);
    let activeForIp = 0;
    for (const e of this.map.values()) {
      if (e.ip === ip && e.status === 'PENDING') activeForIp += 1;
    }
    if (activeForIp >= PAIR_MAX_PER_IP) {
      return { error: 'Too many pending pairing requests from this device. Wait for approval or try again shortly.' };
    }
    if (this.map.size >= PAIR_MAX_PENDING) {
      return { error: 'Too many pending link requests on the Host Terminal. Try again shortly.' };
    }
    const cleanName = (String(deviceName || '').trim() || 'Node Terminal').slice(0, 64);
    const id = newUuid();
    const pollSecret = generateSecureToken('rps_');
    const matchCode = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    const expiresAt = nowTs + PAIR_REQUEST_TTL_SECS;
    this.map.set(id, {
      id,
      device_name: cleanName,
      app_version: appVersion || null,
      protocol_version: protocolVersion ?? null,
      ip: String(ip || ''),
      match_code: matchCode,
      poll_secret_hash: sha256Hex(pollSecret),
      created_at: nowTs,
      expires_at: expiresAt,
      status: 'PENDING',
      payload: null,
    });
    return {
      request_id: id,
      poll_secret: pollSecret,
      match_code: matchCode,
      device_name: cleanName,
      expires_at: expiresAt,
    };
  }

  listPending(nowTs) {
    this._prune(nowTs);
    return Array.from(this.map.values())
      .filter((e) => e.status === 'PENDING')
      .sort((a, b) => a.created_at - b.created_at)
      .map((e) => ({
        id: e.id,
        device_name: e.device_name,
        app_version: e.app_version,
        protocol_version: e.protocol_version,
        ip: e.ip,
        match_code: e.match_code,
        created_at: e.created_at,
        expires_at: e.expires_at,
      }));
  }

  takePendingDeviceInfo(id, expectedMatchCode, nowTs) {
    this._prune(nowTs);
    const entry = this.map.get(id);
    if (!entry || entry.status !== 'PENDING') return { error: 'PAIR_REQUEST_EXPIRED' };
    if (entry.match_code !== String(expectedMatchCode || '').trim()) return { error: 'MATCH_CODE_MISMATCH' };
    return {
      deviceName: entry.device_name,
      appVersion: entry.app_version,
      protocolVersion: entry.protocol_version,
    };
  }

  markApproved(id, payload, nowTs) {
    this._prune(nowTs);
    const entry = this.map.get(id);
    if (!entry || entry.status !== 'PENDING') return false;
    entry.status = 'APPROVED';
    entry.payload = payload;
    entry.expires_at = nowTs + 60;
    return true;
  }

  markRejected(id, nowTs) {
    this._prune(nowTs);
    const entry = this.map.get(id);
    if (!entry || entry.status !== 'PENDING') return false;
    entry.status = 'REJECTED';
    entry.expires_at = nowTs + 60;
    return true;
  }

  poll(id, pollSecret, nowTs) {
    this._prune(nowTs);
    const entry = this.map.get(id);
    if (!entry) return { status: 'EXPIRED' };
    if (entry.poll_secret_hash !== sha256Hex(String(pollSecret || '').trim())) return { status: 'EXPIRED' };
    if (entry.status === 'PENDING') {
      return { status: 'PENDING', match_code: entry.match_code, expires_at: entry.expires_at };
    }
    if (entry.status === 'REJECTED') {
      this.map.delete(id);
      return { status: 'REJECTED' };
    }
    if (entry.status === 'APPROVED') {
      const payload = { ...(entry.payload || {}), status: 'APPROVED' };
      this.map.delete(id);
      return payload;
    }
    return { status: 'EXPIRED' };
  }
}

const rateBuckets = new Map();
function checkRateLimit(bucket, ip, maxHits, windowSecs) {
  const now = unixNow();
  if (rateBuckets.size > 256) {
    for (const [k, tsList] of rateBuckets.entries()) {
      const kept = tsList.filter((t) => now - t < windowSecs);
      if (kept.length) rateBuckets.set(k, kept);
      else rateBuckets.delete(k);
    }
  }
  const key = `${bucket}:${ip}`;
  const list = (rateBuckets.get(key) || []).filter((t) => now - t < windowSecs);
  if (list.length >= maxHits) {
    rateBuckets.set(key, list);
    return false;
  }
  list.push(now);
  rateBuckets.set(key, list);
  return true;
}

function attachVersionHeaders(res, appVersion) {
  res.setHeader(PROTOCOL_HEADER, String(PROTOCOL_VERSION));
  res.setHeader(MIN_PROTOCOL_HEADER, String(MIN_LAN_PROTOCOL_VERSION));
  res.setHeader(APP_VERSION_HEADER, String(appVersion || '0.1.0'));
  res.setHeader(CLIENT_KIND_HEADER, 'master');
}

function sendJson(res, appVersion, status, body, extraHeaders = {}) {
  attachVersionHeaders(res, appVersion);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > LAN_MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(undefined);
      }
    });
    req.on('error', reject);
  });
}

function buildTokenBoardSnapshot(db, nowTs) {
  const cutoffRow = db.conn.prepare('SELECT day_cutoff_hour FROM outlet_snapshot LIMIT 1').get();
  const cutoff = cutoffRow ? Number(cutoffRow.day_cutoff_hour) || 4 : 4;
  const outletRow = db.conn.prepare('SELECT trade_name FROM outlet_snapshot LIMIT 1').get();
  const outletName = outletRow ? outletRow.trade_name : 'Rasava';
  const bizDate = businessDateWithCutoff(nowTs, cutoff);
  const rows = db.conn.prepare(`
    SELECT o.token_number, o.order_channel_code,
           MAX(CASE WHEN k.kitchen_status = 'READY' THEN 1 ELSE 0 END) AS has_ready,
           MAX(CASE WHEN k.kitchen_status IN ('PENDING','PREPARING') THEN 1 ELSE 0 END) AS has_prep
    FROM orders o
    LEFT JOIN kitchen_order_tickets k ON k.order_id = o.id AND k.kot_type != 'VOID'
    WHERE o.token_number IS NOT NULL
      AND (o.token_date = ? OR o.token_date IS NULL)
      AND o.status IN ('OPEN', 'BILLED', 'HOLD')
    GROUP BY o.id, o.token_number, o.order_channel_code
    ORDER BY o.updated_at DESC
    LIMIT 60
  `).all(bizDate);
  const preparing = [];
  const ready = [];
  for (const r of rows) {
    const entry = { token: r.token_number, channel: r.order_channel_code };
    if (r.has_ready === 1 && r.has_prep === 0) ready.push(entry);
    else preparing.push(entry);
  }
  return { outlet_name: outletName, business_date: bizDate, updated_at: nowTs, preparing, ready };
}

const TOKEN_DISPLAY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Rasava Token Display</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; font-family:system-ui,-apple-system,sans-serif; background:#09090b; color:#fafafa; min-height:100vh; display:flex; flex-direction:column; }
  header { display:flex; justify-content:space-between; align-items:center; padding:18px 28px; border-bottom:1px solid #27272a; }
  header h1 { margin:0; font-size:1.5rem; letter-spacing:0.02em; }
  header button { background:#27272a; color:#fafafa; border:1px solid #3f3f46; border-radius:8px; padding:8px 14px; cursor:pointer; font-size:0.9rem; }
  main { flex:1; display:grid; grid-template-columns:1fr 1fr; gap:24px; padding:24px 28px; }
  section { background:#111114; border:1px solid #27272a; border-radius:16px; padding:20px; }
  h2 { margin:0 0 16px; font-size:1.25rem; text-transform:uppercase; letter-spacing:0.08em; }
  .prep h2 { color:#f59e0b; }
  .ready h2 { color:#22c55e; }
  .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(140px,1fr)); gap:14px; }
  .tok { border-radius:12px; padding:20px 12px; text-align:center; font-size:2.4rem; font-weight:800; font-variant-numeric:tabular-nums; }
  .prep .tok { background:#291f0e; border:1px solid #854d0e; color:#fde68a; }
  .ready .tok { background:#0d2818; border:1px solid #166534; color:#86efac; }
  .ch { display:block; font-size:0.75rem; font-weight:600; opacity:0.75; margin-top:4px; letter-spacing:0.06em; }
  .empty { color:#71717a; font-size:1rem; padding:24px 0; }
</style>
</head>
<body>
<header>
  <h1 id="outlet">Rasava Token Display</h1>
  <button id="soundBtn">Enable Voice Callout</button>
</header>
<main>
  <section class="prep"><h2>Preparing</h2><div id="prepGrid" class="grid"></div></section>
  <section class="ready"><h2>Ready for Pickup</h2><div id="readyGrid" class="grid"></div></section>
</main>
<script>
let voiceOn = false;
let prevReady = new Set();
document.getElementById('soundBtn').onclick = () => {
  voiceOn = !voiceOn;
  document.getElementById('soundBtn').textContent = voiceOn ? 'Voice On' : 'Enable Voice Callout';
};
function renderList(el, list) {
  el.textContent = '';
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'None right now';
    el.appendChild(empty);
    return;
  }
  for (const x of list) {
    const card = document.createElement('div');
    card.className = 'tok';
    card.appendChild(document.createTextNode(String(x.token || '')));
    const ch = document.createElement('span');
    ch.className = 'ch';
    ch.textContent = String(x.channel || '').replace(/_/g, ' ');
    card.appendChild(ch);
    el.appendChild(card);
  }
}
async function tick() {
  try {
    const res = await fetch('/lan/token-board', { cache: 'no-store' });
    const data = await res.json();
    document.getElementById('outlet').textContent = data.outlet_name || 'Rasava Token Display';
    renderList(document.getElementById('prepGrid'), data.preparing || []);
    renderList(document.getElementById('readyGrid'), data.ready || []);
    const nextReady = new Set((data.ready || []).map(x => x.token));
    if (voiceOn && 'speechSynthesis' in window) {
      for (const tok of nextReady) {
        if (!prevReady.has(tok)) {
          speechSynthesis.speak(new SpeechSynthesisUtterance(\`Token \${tok.replace(/-/g,' ')} is ready\`));
        }
      }
    }
    prevReady = nextReady;
  } catch {}
}
tick();
setInterval(tick, 2000);
</script>
</body>
</html>`;

function createLanHandler(state, dispatchSharedRoute) {
  return async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = (req.method || 'GET').toUpperCase();
    const remoteIp = req.socket?.remoteAddress || '0.0.0.0';

    try {
      // Public routes
      if (pathname === '/lan/health' && method === 'GET') {
        const outlet = state.db.loadOutlet();
        const ident = state.db.loadIdentity();
        const payload = {
          status: 'ok',
          service: 'rasava-lan-hub',
          app_version: state.appVersion,
          protocol_version: PROTOCOL_VERSION,
          min_protocol_version: MIN_LAN_PROTOCOL_VERSION,
          schema_version: state.db.schemaVersion(),
          capabilities: TERMINAL_CAPABILITIES,
          event_seq: state.eventSeq,
          outlet_code: outlet ? outlet.outlet_code : null,
          outlet_name: outlet ? outlet.trade_name : null,
          station_code: ident ? ident.device_code : null,
          station_status: ident ? ident.device_status : null,
          port: state.lanPort,
        };
        const nonce = (url.searchParams.get('nonce') || '').trim();
        if (ident && nonce.length >= 16 && nonce.length <= 128 && /^[a-zA-Z0-9_-]+$/.test(nonce)) {
          payload.station_pubkey_b64 = ident.device_pubkey_b64;
          const sig = signLanChallenge(ident.device_privkey_b64, ident.device_code, nonce);
          if (sig) payload.challenge_signature = sig;
        }
        return sendJson(res, state.appVersion, 200, payload);
      }

      if (pathname === '/lan/token-board' && method === 'GET') {
        if (!checkRateLimit('token_board', remoteIp, 90, 60)) {
          const e = jsonErr(429, 'RATE_LIMITED', 'Too many requests.');
          return sendJson(res, state.appVersion, e.status, e.body);
        }
        return sendJson(res, state.appVersion, 200, buildTokenBoardSnapshot(state.db, unixNow()));
      }

      if (pathname === '/display/tokens' && method === 'GET') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(TOKEN_DISPLAY_HTML);
        return;
      }

      if (pathname === '/lan/pair/request' && method === 'POST') {
        const body = (await readBody(req)) || {};
        const headerProto = req.headers[PROTOCOL_HEADER] ? Number(req.headers[PROTOCOL_HEADER]) : null;
        const proto = body.protocol_version !== undefined ? Number(body.protocol_version) : headerProto;
        const compat = checkLanProtocolCompat(proto);
        if (!compat.ok) {
          return sendJson(res, state.appVersion, 426, {
            error: {
              code: 'PROTOCOL_UPGRADE_REQUIRED',
              message: compat.error,
              details: {
                target: 'secondary',
                client_protocol_version: proto,
                protocol_version: PROTOCOL_VERSION,
                min_protocol_version: MIN_LAN_PROTOCOL_VERSION,
                master_app_version: state.appVersion,
              },
            },
          });
        }
        const appVer = body.app_version || (req.headers[APP_VERSION_HEADER] ? String(req.headers[APP_VERSION_HEADER]).trim() : null);
        const created = state.lanPairRequests.create(body.device_name, appVer, proto, remoteIp, unixNow());
        if (created.error) {
          const e = jsonErr(429, 'PAIR_RATE_LIMITED', created.error);
          return sendJson(res, state.appVersion, e.status, e.body);
        }
        created.master_app_version = state.appVersion;
        created.master_protocol_version = PROTOCOL_VERSION;
        created.min_protocol_version = MIN_LAN_PROTOCOL_VERSION;
        const outlet = state.db.loadOutlet();
        if (outlet) {
          created.outlet_code = outlet.outlet_code;
          created.outlet_name = outlet.trade_name;
        }
        const ident = state.db.loadIdentity();
        if (ident) created.station_code = ident.device_code;
        state.emitLocal('LAN_PAIR_REQUESTED');
        return sendJson(res, state.appVersion, 200, created);
      }

      if (pathname === '/lan/pair/poll' && method === 'POST') {
        if (!checkRateLimit('pair_poll', remoteIp, 60, 60)) {
          const e = jsonErr(429, 'RATE_LIMITED', 'Too many pairing poll requests.');
          return sendJson(res, state.appVersion, e.status, e.body);
        }
        const body = (await readBody(req)) || {};
        return sendJson(res, state.appVersion, 200, state.lanPairRequests.poll(body.request_id, body.poll_secret, unixNow()));
      }

      // Protected routes — enforce Master-only block, protocol compat, X-Lan-Token, and idempotency
      if (MASTER_ONLY_ROUTES.has(pathname)) {
        const e = jsonErr(403, 'MASTER_ONLY_ROUTE', 'This operation can only be run on the Host Terminal.');
        return sendJson(res, state.appVersion, e.status, e.body);
      }

      const clientProto = req.headers[PROTOCOL_HEADER] !== undefined ? Number(req.headers[PROTOCOL_HEADER]) : null;
      const compat = checkLanProtocolCompat(clientProto);
      if (!compat.ok) {
        return sendJson(res, state.appVersion, 426, {
          error: {
            code: 'PROTOCOL_UPGRADE_REQUIRED',
            message: compat.error,
            details: {
              target: 'secondary',
              client_protocol_version: clientProto,
              protocol_version: PROTOCOL_VERSION,
              min_protocol_version: MIN_LAN_PROTOCOL_VERSION,
              master_app_version: state.appVersion,
            },
          },
        });
      }

      const clientAppVer = req.headers[APP_VERSION_HEADER] ? String(req.headers[APP_VERSION_HEADER]).trim().slice(0, 40) : null;
      const idemKey = req.headers[IDEMPOTENCY_KEY_HEADER] ? String(req.headers[IDEMPOTENCY_KEY_HEADER]).trim().slice(0, 128) : null;
      let rawToken = req.headers['x-lan-token'] ? String(req.headers['x-lan-token']) : '';
      if (!rawToken && req.headers.authorization) {
        const auth = String(req.headers.authorization);
        if (auth.startsWith('Bearer ') || auth.startsWith('bearer ')) rawToken = auth.slice(7);
      }

      const nowTs = unixNow();
      const verified = state.db.verifyLanTokenWithMeta(rawToken, clientAppVer, clientProto, nowTs);
      if (!verified) {
        const e = jsonErr(401, 'LAN_DEVICE_REVOKED', 'This Node Terminal is not authorized or was disconnected by the Host Terminal.');
        return sendJson(res, state.appVersion, e.status, e.body);
      }

      // SSE realtime event stream for paired secondary terminals
      if (pathname === '/local/events' && method === 'GET') {
        attachVersionHeaders(res, state.appVersion);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders?.();

        const lastIdRaw = req.headers['last-event-id'];
        const lastId = lastIdRaw !== undefined ? Number(lastIdRaw) : 0;
        let seenSeq = Number.isFinite(lastId) && lastId > 0 ? Math.trunc(lastId) : 0;
        if (seenSeq > 0) {
          const hist = state.eventHistory;
          if (hist.length > 0 && seenSeq + 1 < hist[0].seq) {
            const payload = JSON.stringify({ seq: state.eventSeq, type: 'RESYNC_REQUIRED', ts: unixNow() });
            res.write(`id: ${state.eventSeq}\ndata: ${payload}\n\n`);
            seenSeq = state.eventSeq;
          } else {
            for (const entry of hist) {
              if (entry.seq > seenSeq) {
                seenSeq = entry.seq;
                res.write(`id: ${entry.seq}\ndata: ${JSON.stringify(entry.payload)}\n\n`);
              }
            }
          }
        }

        const listener = (payload) => {
          const seq = Number(payload?.seq) || 0;
          if (seq > 0 && seq <= seenSeq) return;
          if (seq > 0) seenSeq = seq;
          const prefix = seq > 0 ? `id: ${seq}\n` : '';
          try { res.write(`${prefix}data: ${JSON.stringify(payload)}\n\n`); } catch { /* ignore */ }
        };
        const unsub = state.subscribeEvents(listener);
        const ping = setInterval(() => {
          try { res.write(': ping\n\n'); } catch { /* ignore */ }
        }, 20000);
        if (ping.unref) ping.unref();
        req.on('close', () => {
          clearInterval(ping);
          unsub();
        });
        return;
      }

      if (pathname === '/lan/status' && method === 'GET') {
        const st = state.buildStatusPayload();
        if (st.db && typeof st.db === 'object') {
          const copyDb = { ...st.db };
          delete copyDb.path;
          st.db = copyDb;
        }
        return sendJson(res, state.appVersion, 200, st);
      }

      const isMutation = method === 'POST' || method === 'PUT' || method === 'PATCH';
      if (isMutation && idemKey) {
        const cached = state.db.lookupLanIdempotency(verified.id, idemKey);
        if (cached) {
          return sendJson(res, state.appVersion, cached.statusCode, cached.body, { 'X-Idempotent-Replay': 'true' });
        }
      }

      const body = isMutation || method === 'DELETE' ? await readBody(req) : undefined;
      const result = await dispatchSharedRoute(state, method, `${pathname}${url.search}`, req.headers, body);
      const serialized = JSON.stringify(result.body ?? null);
      if (isMutation && idemKey && result.status >= 200 && result.status < 300 && serialized.length <= 2 * 1024 * 1024) {
        state.db.saveLanIdempotency(verified.id, idemKey, method, pathname, result.status, serialized, nowTs);
      }
      return sendJson(res, state.appVersion, result.status, serialized);
    } catch (err) {
      if (err && err.message === 'PAYLOAD_TOO_LARGE') {
        const e = jsonErr(413, 'PAYLOAD_TOO_LARGE', 'Request body too large.');
        return sendJson(res, state.appVersion, e.status, e.body);
      }
      console.error('LAN hub error:', err);
      const e = jsonErr(500, 'INTERNAL_ERROR', 'Internal server error.');
      return sendJson(res, state.appVersion, e.status, e.body);
    }
  };
}

async function startLanHub(state, dispatchSharedRoute) {
  if (state._lanServer) return;
  const preferred = state.lanPreferredPort || 47890;
  const server = http.createServer(createLanHandler(state, dispatchSharedRoute));

  const tryListen = (port) =>
    new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(server.address().port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '0.0.0.0');
    });

  let boundPort;
  try {
    boundPort = await tryListen(preferred);
  } catch (err) {
    console.warn(`preferred LAN hub port ${preferred} unavailable (${err.message}); falling back to OS-assigned port`);
    try {
      boundPort = await tryListen(0);
    } catch (err2) {
      console.error('could not bind LAN hub on fallback port:', err2.message);
      return;
    }
  }

  state._lanServer = server;
  state.lanPort = boundPort;

  const ident = state.db.loadIdentity();
  const outlet = state.db.loadOutlet();
  if (ident && outlet && ident.device_status === 'ACTIVE') {
    state.mdns.startAdvertising(outlet.outlet_code, outlet.trade_name, ident.device_code, boundPort);
  }

  state._lanIpTimer = setInterval(() => {
    state.mdns.refreshIfIpChanged();
  }, 45000);
  if (state._lanIpTimer.unref) state._lanIpTimer.unref();

  console.info(`rasava LAN hub listening on http://0.0.0.0:${boundPort}`);
}

async function stopLanHub(state) {
  state.mdns.stopAdvertising();
  if (state._lanIpTimer) {
    clearInterval(state._lanIpTimer);
    state._lanIpTimer = null;
  }
  if (state._lanServer) {
    const srv = state._lanServer;
    state._lanServer = null;
    state.lanPort = 0;
    await new Promise((resolve) => srv.close(() => resolve()));
  }
}

module.exports = {
  PendingLanRequests,
  buildTokenBoardSnapshot,
  startLanHub,
  stopLanHub,
};
