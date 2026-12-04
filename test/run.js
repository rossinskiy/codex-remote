'use strict';
// End to end check: hub + wrapper (around a fake codex) + a "phone" client.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const pty = require('node-pty');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-test-'));
const home = path.join(tmp, 'home'); const codexHome = path.join(tmp, 'codex');
fs.mkdirSync(home); fs.mkdirSync(codexHome);
const PORT = 17000 + Math.floor(Math.random() * 2000);
process.env.CODEX_REMOTE_HOME = home; process.env.CODEX_HOME = codexHome;
const cfg = require('../src/config');
cfg.saveConfig({ port: PORT, host: '127.0.0.1', passwordHash: cfg.hashPassword('correct horse') });

const env = Object.assign({}, process.env, { CODEX_REMOTE_BIN: path.join(__dirname, 'fake-codex.js') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const req = (method, p, body, cookie) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: Object.assign({ 'Content-Type': 'application/json' }, cookie ? { Cookie: cookie } : {}) }, (res) => {
    let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  });
  r.on('error', reject); if (body) r.write(JSON.stringify(body)); r.end();
});
let pass = 0;
const ok = (name) => { pass++; console.log('  ok  ' + name); };

(async () => {
  const hub = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'hub.js')], { env, stdio: 'inherit' });
  for (let i = 0; i < 30; i++) { await sleep(150); if ((await req('GET', '/healthz').catch(() => ({}))).status === 200) break; }
  assert.strictEqual((await req('GET', '/healthz')).status, 200); ok('hub starts');

  assert.strictEqual((await req('GET', '/api/accounts')).status, 401); ok('api needs login');
  assert.strictEqual((await req('GET', '/nope.html')).status, 404); ok('404 page');
  assert.strictEqual((await req('GET', '/..%2f..%2fpackage.json')).status, 404); ok('no path traversal');
  const bad = await req('POST', '/api/login', { password: 'wrong' });
  assert.strictEqual(bad.status, 401); ok('wrong password rejected');
  const good = await req('POST', '/api/login', { password: 'correct horse' });
  assert.strictEqual(good.status, 200);
  const cookie = good.headers['set-cookie'][0].split(';')[0];
  assert(/HttpOnly/.test(good.headers['set-cookie'][0])); ok('login sets HttpOnly cookie');
  assert.strictEqual(JSON.parse((await req('GET', '/api/me', null, cookie)).body).authed, true);

  // wrapper in a pty so it sees a real terminal
  const wrap = pty.spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'codex-remote.js'), '--yolo'], { name: 'xterm-256color', cols: 100, rows: 30, cwd: tmp, env });
  let local = ''; wrap.onData((d) => (local += d));
  await sleep(2000);
  assert(local.includes('FAKE-CODEX ready args=--yolo'), 'local terminal shows codex: ' + JSON.stringify(local)); ok('wrapper passes args and mirrors output locally');

  const unauth = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((r) => { unauth.on('error', r); unauth.on('close', r); }); ok('websocket refused without login');

  const ph = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Cookie: cookie } });
  const got = []; ph.on('message', (m) => got.push(JSON.parse(m)));
  await new Promise((r) => ph.on('open', r)); await sleep(500);
  const list = got.filter((m) => m.t === 'sessions').pop().list;
  assert.strictEqual(list.length, 1); assert(list[0].alive); ok('phone sees active chat');
  ph.send(JSON.stringify({ t: 'sub', id: list[0].id })); await sleep(300);
  assert(got.find((m) => m.t === 'snap').buffer.includes('FAKE-CODEX')); ok('phone gets terminal snapshot');

  ph.send(JSON.stringify({ t: 'send', id: list[0].id, text: 'hello from phone' }));
  await sleep(2500);
  assert(local.includes('echo: hello from phone'), 'message reached codex'); ok('message from phone reaches codex');
  const chat = got.filter((m) => m.t === 'chat').flatMap((m) => m.messages).concat(got.find((m) => m.t === 'snap').messages);
  assert(chat.some((m) => m.role === 'user' && m.text === 'hello from phone') && chat.some((m) => m.role === 'assistant' && m.text.includes('you said')), JSON.stringify(chat)); ok('chat view receives user and assistant messages');

  // phone asks for a smaller window, then gives it back
  ph.send(JSON.stringify({ t: 'fit', id: list[0].id, cols: 50, rows: 20 })); await sleep(600);
  got.length = 0; ph.send(JSON.stringify({ t: 'sub', id: list[0].id })); await sleep(400);
  const snapSmall = got.find((m) => m.t === 'snap');
  assert(snapSmall.cols === 50 && snapSmall.rows === 20, 'fit applied: ' + snapSmall.cols + 'x' + snapSmall.rows); ok('phone can fit the codex window to its screen');
  ph.send(JSON.stringify({ t: 'unfit', id: list[0].id })); await sleep(600);
  got.length = 0; ph.send(JSON.stringify({ t: 'sub', id: list[0].id })); await sleep(400);
  const snapBig = got.find((m) => m.t === 'snap');
  assert(snapBig.cols === 100 && snapBig.rows === 30, 'restored: ' + snapBig.cols + 'x' + snapBig.rows); ok('real window size is restored');

  wrap.write('quit\r'); await sleep(1200);
  const after = (await new Promise((res) => { ph.send(JSON.stringify({ t: 'sub', id: list[0].id })); setTimeout(res, 200); }), got.filter((m) => m.t === 'sessions').pop().list);
  assert.strictEqual(after[0].alive, false); ok('ended chat is marked ended');

  console.log(`\n${pass} checks passed`);
  ph.close(); hub.kill(); wrap.kill(); fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
