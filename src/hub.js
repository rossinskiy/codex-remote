'use strict';
// The hub: one small web server per PC. Local `codex-remote` wrappers register
// their sessions here; the phone talks to the hub through a password-protected page.
const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');
const cfgLib = require('./config');
const rollout = require('./rollout');
const accounts = require('./accounts');

const PUBLIC = path.join(__dirname, '..', 'public');
const VENDOR = {
  '/vendor/xterm.js': require.resolve('@xterm/xterm/lib/xterm.js'),
  '/vendor/xterm.css': require.resolve('@xterm/xterm/css/xterm.css'),
  '/vendor/addon-fit.js': require.resolve('@xterm/addon-fit/lib/addon-fit.js'),
};
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon', '.png': 'image/png', '.webmanifest': 'application/manifest+json',
};
const SCROLLBACK = 3000;
const MAX_ENDED = 20;
const SESSION_TTL = 30 * 24 * 3600 * 1000;

const config = cfgLib.loadConfig();
const localToken = cfgLib.localToken();
const sessions = new Map(); // id -> session
const browsers = new Set(); // ws of authenticated pages
const claimed = new Set(); // rollout files already bound to a session

// ---------- web auth ----------
const AUTH_FILE = path.join(cfgLib.DIR, 'web-sessions.json');
let webSessions = cfgLib.readJson(AUTH_FILE, {}); // sha256(token) -> expiry ms
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const saveWebSessions = () => cfgLib.writeJson(AUTH_FILE, webSessions);

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  const t = parseCookies(req.headers.cookie).cr_session;
  if (!t) return false;
  const exp = webSessions[sha(t)];
  if (!exp) return false;
  if (exp < Date.now()) { delete webSessions[sha(t)]; saveWebSessions(); return false; }
  return true;
}

const failures = new Map(); // ip -> { n, until }
function lockedFor(ip) {
  const f = failures.get(ip);
  return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 1000) : 0;
}
function recordFailure(ip) {
  const f = failures.get(ip) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 5) f.until = Date.now() + Math.min(2 ** (f.n - 5) * 5000, 15 * 60 * 1000);
  failures.set(ip, f);
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients and same-origin GETs
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

const isLoopback = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';

// ---------- sessions ----------
function summary(s) {
  return {
    id: s.id, cwd: s.cwd, args: s.args, pid: s.pid, startedAt: s.startedAt,
    alive: s.alive, busy: s.busy, cols: s.cols, rows: s.rows, chatId: s.chatId || null,
    title: s.title, hasChat: s.messages.length > 0,
  };
}

function broadcast(msg, filter) {
  const data = JSON.stringify(msg);
  for (const ws of browsers) {
    if (ws.readyState === 1 && (!filter || filter(ws))) ws.send(data);
  }
}
const pushSessions = () => broadcast({ t: 'sessions', list: [...sessions.values()].map(summary) });

function makeTitle(cwd) {
  const parts = String(cwd || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || cwd || 'codex';
}

function pruneEnded() {
  const ended = [...sessions.values()].filter((s) => !s.alive).sort((a, b) => a.endedAt - b.endedAt);
  while (ended.length > MAX_ENDED) {
    const s = ended.shift();
    if (s.tailFile) claimed.delete(s.tailFile);
    s.vt.dispose();
    sessions.delete(s.id);
  }
}

function onWrapper(ws) {
  let s = null;
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'hello') {
      const id = String(m.id || '');
      if (!/^[0-9a-f-]{8,64}$/i.test(id)) return ws.close();
      s = sessions.get(id);
      if (!s) {
        s = { id, messages: [], busy: false, tail: null, tailFile: null, chatId: null };
        s.vt = new Terminal({ cols: m.cols || 80, rows: m.rows || 24, scrollback: SCROLLBACK, allowProposedApi: true });
        s.ser = new SerializeAddon();
        s.vt.loadAddon(s.ser);
        sessions.set(id, s);
      }
      Object.assign(s, {
        cwd: String(m.cwd || ''), args: Array.isArray(m.args) ? m.args.map(String) : [], pid: m.pid,
        startedAt: s.startedAt || m.startedAt || Date.now(), cols: m.cols || 80, rows: m.rows || 24,
        alive: true, ws, title: makeTitle(m.cwd),
      });
      if (s.vt.cols !== s.cols || s.vt.rows !== s.rows) s.vt.resize(s.cols, s.rows);
      if (s.chatId) ws.send(JSON.stringify({ t: 'chatid', id: s.chatId }));
      pushSessions();
    } else if (!s) {
      return;
    } else if (m.t === 'out') {
      s.vt.write(m.d);
      broadcast({ t: 'out', id: s.id, d: m.d }, (b) => b.sub === s.id);
    } else if (m.t === 'size') {
      s.cols = m.cols; s.rows = m.rows;
      s.vt.resize(s.cols, s.rows);
      broadcast({ t: 'size', id: s.id, cols: s.cols, rows: s.rows }, (b) => b.sub === s.id);
    } else if (m.t === 'exit') {
      s.alive = false; s.busy = false; s.endedAt = Date.now(); s.exitCode = m.code;
      pushSessions(); pruneEnded();
    }
  });
  ws.on('close', () => {
    if (s && s.ws === ws) {
      s.ws = null;
      // a clean 'exit' already flagged it; an abrupt loss keeps it listed as ended too
      if (s.alive) { s.alive = false; s.endedAt = Date.now(); }
      pushSessions();
    }
  });
}

// Binds sessions to their rollout file and streams new chat messages.
function tickRollouts() {
  for (const s of sessions.values()) {
    if (!s.tail && s.alive) {
      const hit = rollout.findRolloutFor(s.cwd, s.startedAt, claimed);
      if (hit) {
        claimed.add(hit.file);
        s.tail = new rollout.RolloutTail(hit.file);
        s.tailFile = hit.file;
        s.chatId = hit.id;
        if (s.ws) s.ws.send(JSON.stringify({ t: 'chatid', id: hit.id }));
        pushSessions();
      }
    }
    if (!s.tail) continue;
    const r = s.tail.poll();
    let changed = false;
    if (r.busy !== undefined && r.busy !== s.busy) { s.busy = r.busy; changed = true; }
    if (r.messages.length) {
      const seen = new Set(s.messages.map((m) => m.id));
      const fresh = r.messages.filter((m) => !seen.has(m.id));
      if (fresh.length) {
        const wasEmpty = s.messages.length === 0;
        s.messages.push(...fresh);
        if (s.messages.length > 1500) s.messages.splice(0, s.messages.length - 1500);
        broadcast({ t: 'chat', id: s.id, messages: fresh }, (b) => b.sub === s.id);
        if (wasEmpty) changed = true;
      }
    }
    if (changed) pushSessions();
  }
}

// ---------- accounts ----------
let lastFp = accounts.fingerprint();
async function accountsPayload(live) {
  try { return { t: 'accounts', ...(await accounts.list(live)) }; } catch (e) { return { t: 'accounts', error: e.message, accounts: [] }; }
}
setInterval(async () => {
  const fp = accounts.fingerprint();
  if (fp !== lastFp) {
    lastFp = fp;
    broadcast(await accountsPayload(false));
  }
}, 2000).unref();

// ---------- http ----------
function send(res, code, body, headers = {}) {
  res.writeHead(code, Object.assign({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  }, headers));
  res.end(body);
}
const json = (res, code, obj, headers) => send(res, code, JSON.stringify(obj), Object.assign({ 'Content-Type': 'application/json' }, headers));

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function serveFile(res, file, extra) {
  fs.readFile(file, (err, data) => {
    if (err) return notFound(res);
    send(res, 200, data, Object.assign({ 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' }, extra));
  });
}
function notFound(res) {
  fs.readFile(path.join(PUBLIC, '404.html'), (err, data) => send(res, 404, err ? 'Not found' : data, { 'Content-Type': 'text/html; charset=utf-8' }));
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = req.socket.remoteAddress;

  if (p === '/healthz') return json(res, 200, { ok: true, app: 'codex-remote' });

  if (p === '/api/login' && req.method === 'POST') {
    if (!sameOrigin(req)) return json(res, 403, { error: 'bad origin' });
    const wait = lockedFor(ip);
    if (wait) return json(res, 429, { error: `Too many attempts. Try again in ${wait}s.` });
    let body;
    try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad request' }); }
    const stored = cfgLib.loadConfig().passwordHash;
    if (!stored) return json(res, 503, { error: 'No password set. Run: codex-remote --remote-passwd' });
    if (!verifyDelayed(body.password, stored)) {
      recordFailure(ip);
      return json(res, 401, { error: 'Wrong password.' });
    }
    failures.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    webSessions[sha(token)] = Date.now() + SESSION_TTL;
    saveWebSessions();
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return json(res, 200, { ok: true }, { 'Set-Cookie': `cr_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${secure}` });
  }

  if (p === '/api/logout' && req.method === 'POST') {
    const t = parseCookies(req.headers.cookie).cr_session;
    if (t) { delete webSessions[sha(t)]; saveWebSessions(); }
    return json(res, 200, { ok: true }, { 'Set-Cookie': 'cr_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }

  if (p === '/api/me') return json(res, 200, { authed: isAuthed(req) });

  if (p.startsWith('/api/')) {
    if (!isAuthed(req)) return json(res, 401, { error: 'login required' });
    if (req.method === 'POST' && !sameOrigin(req)) return json(res, 403, { error: 'bad origin' });
    if (p === '/api/accounts' && req.method === 'GET') return json(res, 200, await accountsPayload(url.searchParams.get('live') === '1'));
    if (p === '/api/accounts/switch' && req.method === 'POST') {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'bad request' }); }
      try {
        const r = await accounts.switchTo(String(body.key));
        lastFp = accounts.fingerprint();
        const payload = { t: 'accounts', ...r };
        broadcast(payload);
        return json(res, 200, payload);
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    return json(res, 404, { error: 'not found' });
  }

  // static
  if (p === '/vendor/xterm.js' || p === '/vendor/xterm.css' || p === '/vendor/addon-fit.js') return serveFile(res, VENDOR[p], { 'Cache-Control': 'public, max-age=86400' });
  const rel = p === '/' ? '/index.html' : p;
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return notFound(res);
  const cache = rel.startsWith('/assets/') ? { 'Cache-Control': 'public, max-age=86400' } : {};
  return serveFile(res, file, cache);
}

// constant-ish time failure so wrong guesses cost the same as right ones
function verifyDelayed(pw, stored) {
  try { return cfgLib.verifyPassword(pw, stored); } catch { return false; }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => { try { json(res, 500, { error: 'server error' }); } catch { /* ignore */ } log('error', e.stack); });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 << 20 });
server.on('upgrade', (req, socket, head) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/wrap') {
    if (!isLoopback(req.socket.remoteAddress) || req.headers['x-token'] !== localToken) return socket.destroy();
    return wss.handleUpgrade(req, socket, head, onWrapper);
  }
  if (p === '/ws') {
    if (!isAuthed(req) || !sameOrigin(req)) return socket.destroy();
    return wss.handleUpgrade(req, socket, head, onBrowser);
  }
  socket.destroy();
});

async function onBrowser(ws) {
  ws.sub = null;
  ws.fitted = new Set();
  browsers.add(ws);
  ws.send(JSON.stringify({ t: 'sessions', list: [...sessions.values()].map(summary) }));
  ws.send(JSON.stringify(await accountsPayload(false)));
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'sub') {
      const s = sessions.get(m.id);
      ws.sub = null;
      if (!s) return;
      // Flush pending output, then send the exact screen and start live updates in the same tick.
      s.vt.write('', () => {
        if (ws.readyState !== 1) return;
        ws.send(JSON.stringify({ t: 'snap', id: s.id, buffer: s.ser.serialize(), cols: s.vt.cols, rows: s.vt.rows, messages: s.messages, busy: s.busy, alive: s.alive }));
        ws.sub = s.id;
      });
      return;
    }
    const s = sessions.get(m.id);
    if (!s || !s.alive || !s.ws) return;
    if (m.t === 'fit') {
      const cols = Math.floor(m.cols), rows = Math.floor(m.rows);
      if (cols >= 20 && cols <= 300 && rows >= 8 && rows <= 120) { ws.fitted.add(s.id); s.ws.send(JSON.stringify({ t: 'fit', cols, rows })); }
    } else if (m.t === 'unfit') {
      ws.fitted.delete(s.id);
      s.ws.send(JSON.stringify({ t: 'unfit' }));
    } else if (m.t === 'in' && typeof m.d === 'string' && m.d.length < 8192) {
      s.ws.send(JSON.stringify({ t: 'in', d: m.d }));
    } else if (m.t === 'send' && typeof m.text === 'string' && m.text.length < 100000) {
      // Bracketed paste keeps newlines inside the message; the delayed Enter submits it.
      s.ws.send(JSON.stringify({ t: 'in', d: '\x1b[200~' + m.text.replace(/\x1b/g, '') + '\x1b[201~' }));
      setTimeout(() => { if (s.ws) s.ws.send(JSON.stringify({ t: 'in', d: '\r' })); }, 250);
    } else if (m.t === 'restart') {
      s.ws.send(JSON.stringify({ t: 'restart' }));
    }
  });
  ws.on('close', () => {
    browsers.delete(ws);
    // give the PC its real window size back when the phone goes away
    for (const id of ws.fitted) { const s = sessions.get(id); if (s && s.ws) s.ws.send(JSON.stringify({ t: 'unfit' })); }
  });
}

function log(level, msg) {
  try { fs.appendFileSync(cfgLib.FILES.log, `${new Date().toISOString()} ${level} ${msg}\n`); } catch { /* ignore */ }
}

function start() {
  cfgLib.ensureDir();
  server.on('error', (e) => { log('error', e.message); process.exit(e.code === 'EADDRINUSE' ? 0 : 1); });
  server.listen(config.port, config.host, () => {
    cfgLib.writeJson(cfgLib.FILES.state, { port: config.port, pid: process.pid, startedAt: Date.now() });
    log('info', `hub listening on ${config.host}:${config.port}`);
  });
  setInterval(tickRollouts, 1200).unref();
  const cleanup = () => { try { fs.unlinkSync(cfgLib.FILES.state); } catch { /* ignore */ } process.exit(0); };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

if (require.main === module) start();
module.exports = { start };
