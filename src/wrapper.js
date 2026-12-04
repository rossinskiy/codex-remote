'use strict';
// codex-remote: runs the real `codex` in a pseudo terminal, mirrors it 1:1 to your
// terminal, and streams the same session to the hub so a phone can watch and type.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');
const cfgLib = require('./config');

// Subcommands that are not an interactive chat: hand them straight to codex.
const PASSTHROUGH = new Set(['exec', 'e', 'login', 'logout', 'mcp', 'mcp-server', 'app-server', 'completion', 'proto', 'debug', 'apply', 'a', 'cloud', 'features', 'help', 'update', 'plugin']);
// Flags that consume the next argument, used to find the first real subcommand.
const VALUE_FLAGS = new Set(['-m', '--model', '-c', '--config', '-p', '--profile', '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval', '-i', '--image', '--enable', '--disable', '--add-dir', '--local-provider', '--oss-provider']);

function splitArgs(argv) {
  const own = { passwd: false, url: false, stop: false, off: false };
  const rest = [];
  for (const a of argv) {
    if (a === '--remote-passwd') own.passwd = true;
    else if (a === '--remote-url') own.url = true;
    else if (a === '--remote-stop') own.stop = true;
    else if (a === '--remote-off') own.off = true;
    else rest.push(a);
  }
  return { own, rest };
}

function firstPositional(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return args[i + 1];
    if (a.startsWith('-')) { if (VALUE_FLAGS.has(a)) i++; continue; }
    return a;
  }
  return undefined;
}

// Leading flags only (no prompt, no subcommand): what survives a restart.
function leadingFlags(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) break;
    out.push(a);
    if (VALUE_FLAGS.has(a) && args[i + 1] !== undefined) out.push(args[++i]);
  }
  return out;
}

function resolveCodex() {
  if (process.env.CODEX_REMOTE_BIN) return { file: process.execPath, prefix: [process.env.CODEX_REMOTE_BIN] };
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const win = process.platform === 'win32';
  for (const d of dirs) {
    if (win) {
      const cmd = path.join(d, 'codex.cmd');
      if (!fs.existsSync(cmd)) continue;
      const m = /"%dp0%\\([^"]*codex\.js)"/.exec(fs.readFileSync(cmd, 'utf8'));
      if (m) return { file: process.execPath, prefix: [path.join(d, m[1])] };
      return { file: process.env.ComSpec || 'cmd.exe', prefix: ['/d', '/c', cmd] };
    }
    const f = path.join(d, 'codex');
    if (fs.existsSync(f)) return { file: f, prefix: [] };
  }
  return null;
}

function lanUrl(port) {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return `http://${i.address}:${port}`;
  }
  return `http://localhost:${port}`;
}

function promptHidden(question) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let buf = '';
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData);
          process.stdout.write('\n');
          return resolve(buf);
        }
        if (c === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (c === '\u007f' || c === '\b') buf = buf.slice(0, -1);
        else buf += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function setPassword() {
  if (!process.stdin.isTTY) { console.error('codex-remote: a terminal is needed to set the password.'); process.exit(1); }
  for (;;) {
    const a = await promptHidden('codex-remote: choose a password for the phone page (min 8 chars): ');
    if (a.length < 8) { console.log('Too short.'); continue; }
    const b = await promptHidden('Repeat it: ');
    if (a !== b) { console.log('Does not match, try again.'); continue; }
    const cfg = cfgLib.loadConfig();
    cfg.passwordHash = cfgLib.hashPassword(a);
    cfgLib.saveConfig(cfg);
    console.log('Password saved. Active web logins stay valid until you restart the hub.');
    return;
  }
}

function healthy(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 800 }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b.includes('codex-remote')));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function ensureHub(port) {
  if (await healthy(port)) return true;
  cfgLib.ensureDir();
  const out = fs.openSync(cfgLib.FILES.log, 'a');
  const child = spawn(process.execPath, [path.join(__dirname, 'hub.js')], { detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await healthy(port)) return true;
  }
  return false;
}

function stopHub() {
  const st = cfgLib.readJson(cfgLib.FILES.state, null);
  if (!st || !st.pid) return console.log('codex-remote: hub is not running.');
  try { process.kill(st.pid); console.log('codex-remote: hub stopped.'); } catch { console.log('codex-remote: hub was not running.'); }
  try { fs.unlinkSync(cfgLib.FILES.state); } catch { /* ignore */ }
}

function runPlain(codex, args) {
  const r = spawnSync(codex.file, [...codex.prefix, ...args], { stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}

async function main(argv) {
  const { own, rest } = splitArgs(argv);
  if (own.passwd) { await setPassword(); return; }
  if (own.stop) { stopHub(); return; }
  const cfg = cfgLib.loadConfig();
  if (own.url) { console.log(lanUrl(cfg.port)); return; }

  const codex = resolveCodex();
  if (!codex) { console.error('codex-remote: could not find the `codex` command on PATH.'); process.exit(127); }

  const sub = firstPositional(rest);
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !(sub && PASSTHROUGH.has(sub)) && !rest.includes('--help') && !rest.includes('-h') && !rest.includes('--version') && !rest.includes('-V');
  if (own.off || !interactive) return runPlain(codex, rest);

  if (!cfg.passwordHash) await setPassword();
  const hubOk = await ensureHub(cfg.port);
  if (hubOk) process.stdout.write(`\x1b[2mcodex-remote: phone page ${lanUrl(cfg.port)}\x1b[0m\r\n`);
  else process.stdout.write('\x1b[2mcodex-remote: hub did not start, running without remote access\x1b[0m\r\n');

  const pty = require('node-pty');
  const id = crypto.randomUUID();
  const startedAt = Date.now();
  let child = null;
  let restarting = false;
  let chatId = null;
  let forced = null; // size requested by the phone page, null means follow this terminal
  const readSize = () => ({ cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 });
  let real = readSize(); // this terminal's own size, kept apart from what the phone asked for
  const realSize = () => real;
  const size = () => forced || realSize();
  const applySize = () => {
    const s = size();
    if (child) child.resize(s.cols, s.rows);
    sendHub({ t: 'size', cols: s.cols, rows: s.rows });
  };

  // ----- hub link (auto reconnect) -----
  let ws = null;
  const queue = [];
  const sendHub = (m) => {
    const data = JSON.stringify(m);
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(data);
    else if (m.t === 'out') { queue.push(data); if (queue.length > 200) queue.shift(); }
  };
  let closing = false;
  const connect = () => {
    if (closing || !hubOk) return;
    const sock = new WebSocket(`ws://127.0.0.1:${cfg.port}/wrap`, { headers: { 'x-token': cfgLib.localToken() } });
    ws = sock;
    sock.on('open', () => {
      const s = size();
      sock.send(JSON.stringify({ t: 'hello', id, cwd: process.cwd(), args: rest, pid: process.pid, startedAt, cols: s.cols, rows: s.rows }));
      while (queue.length) sock.send(queue.shift());
    });
    sock.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw); } catch { return; }
      if (m.t === 'in' && child) child.write(m.d);
      else if (m.t === 'chatid') chatId = m.id;
      else if (m.t === 'restart') restart();
      else if (m.t === 'fit') { forced = { cols: m.cols, rows: m.rows }; applySize(); }
      else if (m.t === 'unfit') { if (forced) { forced = null; applySize(); } }
    });
    sock.on('close', () => { if (ws === sock) { ws = null; if (!closing) setTimeout(() => ensureHub(cfg.port).then(connect), 2000).unref(); } });
    sock.on('error', () => {});
  };
  connect();

  // ----- pty -----
  const launch = (args) => {
    const s = size();
    child = pty.spawn(codex.file, [...codex.prefix, ...args], {
      name: 'xterm-256color', cols: s.cols, rows: s.rows, cwd: process.cwd(), env: process.env, useConpty: true,
    });
    const mine = child;
    mine.onData((d) => { process.stdout.write(d); sendHub({ t: 'out', d }); });
    mine.onExit(({ exitCode }) => {
      if (mine !== child) return;
      if (restarting) { restarting = false; launch(restartArgs()); return; }
      finish(exitCode);
    });
  };
  const restartArgs = () => (chatId ? [...leadingFlags(rest), 'resume', chatId] : [...leadingFlags(rest), 'resume', '--last']);
  const restart = () => { if (!child || restarting) return; restarting = true; child.kill(); };

  const finish = (code) => {
    closing = true;
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    const done = () => process.exit(code || 0);
    if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({ t: 'exit', code })); setTimeout(done, 150); } else done();
  };

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', (d) => { if (child) child.write(d.toString('utf8')); });
  process.stdout.on('resize', () => {
    const now = readSize();
    // our own resize of the PTY can echo back here, only a different size is a real window change
    if (forced && now.cols === forced.cols && now.rows === forced.rows) return;
    real = now;
    applySize();
  });
  for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => { if (child) child.kill(); finish(143); });

  launch(rest);
}

module.exports = { main, splitArgs, firstPositional, leadingFlags };
