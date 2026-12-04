'use strict';
// Follows the Codex rollout file of one session and turns it into chat messages.
// Codex writes ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, one JSON object per line.
const fs = require('fs');
const path = require('path');
const { CODEX_HOME } = require('./config');

const SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');

function normCwd(p) {
  return String(p || '').replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
    .filter(Boolean)
    .join('\n');
}

// Turns one parsed JSONL record into zero or more chat messages / status updates.
function interpret(rec) {
  const out = { messages: [], busy: undefined, id: undefined };
  if (!rec || typeof rec !== 'object') return out;
  const p = rec.payload || {};
  if (rec.type === 'session_meta') {
    out.id = p.id || p.session_id;
    return out;
  }
  if (rec.type !== 'event_msg') return out;
  const ts = rec.timestamp;
  switch (p.type) {
    case 'task_started': out.busy = true; break;
    case 'task_complete':
    case 'turn_aborted': out.busy = false; break;
    case 'user_message':
      if (p.message) out.messages.push({ id: 'u:' + ts + p.message.length, role: 'user', text: p.message, ts });
      break;
    case 'agent_message':
      if (p.message) out.messages.push({ id: 'a:' + ts + p.message.length, role: 'assistant', text: p.message, ts });
      break;
    case 'item_completed': {
      const it = p.item || {};
      if (it.type === 'UserMessage') {
        const t = textOf(it.content);
        if (t) out.messages.push({ id: it.id, role: 'user', text: t, ts });
      } else if (it.type === 'AgentMessage') {
        const t = textOf(it.content);
        if (t) out.messages.push({ id: it.id, role: 'assistant', text: t, ts, phase: it.phase });
      } else if (it.type === 'CommandExecution') {
        const cmd = Array.isArray(it.command) ? it.command[it.command.length - 1] : String(it.command || '');
        out.messages.push({ id: it.id, role: 'tool', text: cmd, ts, status: it.status });
      } else if (it.type === 'FileChange') {
        const files = Object.keys(it.changes || {}).map((f) => path.basename(f));
        out.messages.push({ id: it.id, role: 'tool', text: 'edited ' + files.join(', '), ts });
      }
      break;
    }
    default:
  }
  return out;
}

class RolloutTail {
  constructor(file) {
    this.file = file;
    this.offset = 0;
    this.rest = '';
  }

  // Reads whatever was appended since the last call.
  poll() {
    let fd;
    const result = { messages: [], busy: undefined, id: undefined };
    try {
      const size = fs.statSync(this.file).size;
      if (size < this.offset) { this.offset = 0; this.rest = ''; }
      if (size === this.offset) return result;
      fd = fs.openSync(this.file, 'r');
      const buf = Buffer.alloc(size - this.offset);
      fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset = size;
      const lines = (this.rest + buf.toString('utf8')).split('\n');
      this.rest = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        const r = interpret(rec);
        result.messages.push(...r.messages);
        if (r.busy !== undefined) result.busy = r.busy;
        if (r.id) result.id = r.id;
      }
    } catch {
      // file vanished or is locked, try again on the next tick
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    return result;
  }
}

function listRollouts(sinceMs) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth < 3) walk(full, depth + 1);
      else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= sinceMs) found.push({ file: full, mtimeMs: st.mtimeMs });
        } catch { /* ignore */ }
      }
    }
  };
  walk(SESSIONS_DIR, 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function readMeta(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(65536);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const first = buf.toString('utf8', 0, n).split('\n')[0];
    const rec = JSON.parse(first);
    if (rec.type !== 'session_meta') return null;
    return { id: rec.payload.id || rec.payload.session_id, cwd: rec.payload.cwd };
  } catch {
    return null;
  }
}

// Picks the rollout file that belongs to a freshly started codex process.
function findRolloutFor(cwd, startedAtMs, claimed) {
  const want = normCwd(cwd);
  for (const c of listRollouts(startedAtMs - 2000)) {
    if (claimed.has(c.file)) continue;
    const meta = readMeta(c.file);
    if (meta && normCwd(meta.cwd) === want) return { file: c.file, id: meta.id };
  }
  return null;
}

module.exports = { RolloutTail, findRolloutFor, interpret, normCwd, SESSIONS_DIR };
