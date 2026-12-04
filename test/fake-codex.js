'use strict';
// Minimal stand-in for `codex` used by the tests: echoes input and writes a rollout file.
const fs = require('fs');
const path = require('path');
const home = process.env.CODEX_HOME;
const dir = path.join(home, 'sessions', '2026', '01', '01');
fs.mkdirSync(dir, { recursive: true });
const id = '00000000-0000-4000-8000-' + String(Date.now()).padStart(12, '0').slice(-12);
const file = path.join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
const w = (o) => fs.appendFileSync(file, JSON.stringify(o) + '\n');
w({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id, cwd: process.cwd() } });
process.stdout.write('FAKE-CODEX ready args=' + process.argv.slice(2).join(',') + '\r\n');
process.stdin.setRawMode(true);
let line = '';
process.stdin.on('data', (d) => {
  for (const ch of d.toString().replace(/\x1b\[20[01]~/g, '')) {
    if (ch === '\r') {
      const text = line; line = '';
      w({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_started' } });
      w({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u' + Date.now(), content: [{ type: 'text', text }] } } });
      process.stdout.write('echo: ' + text + '\r\n');
      w({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'a' + Date.now(), content: [{ type: 'Text', text: 'you said: ' + text }] } } });
      w({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_complete' } });
      if (text === 'quit') process.exit(0);
    } else if (ch === '\x03') process.exit(130);
    else line += ch;
  }
});
