'use strict';
// Shared paths, settings and password hashing. Everything private lives in
// ~/.codex-remote (never inside the repository).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DIR = process.env.CODEX_REMOTE_HOME || path.join(os.homedir(), '.codex-remote');
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const FILES = {
  config: path.join(DIR, 'config.json'),
  token: path.join(DIR, 'local.token'),
  state: path.join(DIR, 'hub.json'),
  log: path.join(DIR, 'hub.log'),
};
const DEFAULT_PORT = 7681;

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  ensureDir();
  fs.writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
}

function loadConfig() {
  return Object.assign({ port: DEFAULT_PORT, host: '0.0.0.0' }, readJson(FILES.config, {}));
}

function saveConfig(cfg) {
  writeJson(FILES.config, cfg);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [kind, saltHex, hashHex] = stored.split('$');
  if (kind !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

// Secret shared between the hub and local codex-remote wrappers. Only they can read it.
function localToken() {
  ensureDir();
  try {
    return fs.readFileSync(FILES.token, 'utf8').trim();
  } catch {
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(FILES.token, token, { mode: 0o600 });
    return token;
  }
}

module.exports = {
  DIR, CODEX_HOME, FILES, DEFAULT_PORT,
  ensureDir, readJson, writeJson, loadConfig, saveConfig,
  hashPassword, verifyPassword, localToken,
};
