'use strict';
// Thin wrapper around the `codex-auth` command so the web page and the PC command
// line always agree on which Codex account is active.
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const { CODEX_HOME } = require('./config');

const REGISTRY = path.join(CODEX_HOME, 'accounts', 'registry.json');
const AUTH = path.join(CODEX_HOME, 'auth.json');

function run(args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    // Args are fixed tokens or validated digits, so building one command string is safe.
    const cmd = ['codex-auth', ...args].join(' ');
    exec(cmd, { timeout, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || err.message).trim().slice(0, 300)));
      resolve(stdout);
    });
  });
}

function shape(a) {
  const win = (w) => (w ? { usedPercent: w.used_percent, windowMinutes: w.window_minutes, resetsAt: w.resets_at } : null);
  return {
    key: a.account_key,
    number: a.number,
    alias: a.alias || null,
    email: a.email || null,
    name: a.account_name || null,
    plan: a.plan || null,
    active: !!a.active,
    primary: win(a.usage && a.usage.primary),
    secondary: win(a.usage && a.usage.secondary),
  };
}

async function list(live) {
  const out = await run(['list', '--json', live ? '--api' : '--skip-api']);
  const j = JSON.parse(out);
  return { active: j.active_account_key, accounts: (j.accounts || []).map(shape) };
}

async function switchTo(key) {
  const { accounts } = await list(false);
  const target = accounts.find((a) => a.key === key);
  if (!target) throw new Error('unknown account');
  // display numbers are passed as plain digits, never user-controlled text
  await run(['switch', String(Number(target.number)), '--skip-api']);
  return list(false);
}

// Cheap fingerprint that changes whenever codex-auth switches account on the PC.
function fingerprint() {
  const parts = [];
  for (const f of [REGISTRY, AUTH]) {
    try { const st = fs.statSync(f); parts.push(st.mtimeMs + ':' + st.size); } catch { parts.push('-'); }
  }
  return parts.join('|');
}

module.exports = { list, switchTo, fingerprint };
