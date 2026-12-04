'use strict';
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };

  // ---------- theme ----------
  const root = document.documentElement;
  const savedTheme = localStorage.getItem('cr-theme');
  root.dataset.theme = savedTheme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark');
  const setThemeColor = () => { const m = document.querySelector('meta[name="theme-color"]'); if (m) m.content = root.dataset.theme === 'light' ? '#ffffff' : '#000000'; };
  setThemeColor();
  $('theme-btn').addEventListener('click', () => {
    root.dataset.theme = root.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('cr-theme', root.dataset.theme);
    setThemeColor();
    if (term) term.options.theme = termTheme();
  });

  // ---------- state ----------
  let ws = null;
  let sessions = [];
  let current = null; // session id
  let msgs = [];
  let busy = false;
  let alive = true;
  let accounts = { accounts: [], active: null };
  let term = null, fit = null, termReady = false, tab = 'chat';
  let fitOn = localStorage.getItem('cr-fit') ? localStorage.getItem('cr-fit') === '1' : innerWidth < 900;
  let fitted = false;

  // ---------- login ----------
  const showLogin = () => { $('app').hidden = true; $('login').hidden = false; $('password').focus(); };
  const showApp = () => { $('login').hidden = true; $('app').hidden = false; connect(); };

  $('pw-toggle').addEventListener('click', () => {
    const inp = $('password');
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $('pw-toggle').textContent = show ? 'Hide' : 'Show';
    $('pw-toggle').setAttribute('aria-pressed', String(show));
    $('pw-toggle').setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });

  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('login-error');
    err.hidden = true;
    $('login-btn').disabled = true;
    try {
      const r = await fetch('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('password').value }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) { $('password').value = ''; showApp(); }
      else { err.textContent = j.error || 'Could not sign in.'; err.hidden = false; }
    } catch { err.textContent = 'Cannot reach the PC. Is codex-remote running?'; err.hidden = false; }
    $('login-btn').disabled = false;
  });

  $('logout-btn').addEventListener('click', async () => {
    await fetch('/api/logout', { method: 'POST' }).catch(() => {});
    if (ws) ws.close();
    ws = null;
    showLogin();
  });

  // ---------- socket ----------
  let retry = 0;
  function connect() {
    if (ws && ws.readyState <= 1) return;
    const sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws = sock;
    sock.onopen = () => { retry = 0; if (current) sock.send(JSON.stringify({ t: 'sub', id: current })); };
    sock.onmessage = (ev) => handle(JSON.parse(ev.data));
    sock.onclose = async () => {
      if (ws !== sock) return;
      const me = await fetch('/api/me').then((r) => r.json()).catch(() => null);
      if (me && !me.authed) return showLogin();
      setTimeout(connect, Math.min(1000 * 2 ** retry++, 8000));
    };
  }
  const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); };

  function handle(m) {
    if (m.t === 'sessions') { sessions = m.list; renderList(); updateHead(); }
    else if (m.t === 'accounts') { accounts = m; renderAccountBtn(); if ($('acct-dialog').open) renderAccounts(); }
    else if (m.t === 'snap' && m.id === current) {
      msgs = m.messages; busy = m.busy; alive = m.alive;
      renderChat(true);
      if (termReady) applySnap(m);
      else pendingSnap = m;
      updateHead();
    } else if (m.t === 'chat' && m.id === current) { msgs.push(...m.messages); appendMessages(m.messages); }
    else if (m.t === 'out' && m.id === current && termReady) term.write(m.d);
    else if (m.t === 'size' && m.id === current) { const s = sessions.find((x) => x.id === current); if (s) { s.cols = m.cols; s.rows = m.rows; } if (termReady) sizeTerm(m.cols, m.rows); }
  }

  // ---------- sessions list ----------
  function renderList() {
    const ul = $('session-list');
    ul.textContent = '';
    $('empty').hidden = sessions.length > 0;
    const sorted = [...sessions].sort((a, b) => (b.alive - a.alive) || (b.startedAt - a.startedAt));
    for (const s of sorted) {
      const li = el('li', 'row');
      li.tabIndex = 0;
      li.setAttribute('role', 'button');
      if (s.id === current) li.setAttribute('aria-current', 'true');
      const main = el('div', 'row-main');
      main.append(el('div', 'row-name', s.title));
      const sub = el('div', 'row-sub'); const bdi = el('bdi', '', s.cwd); sub.append(bdi);
      main.append(sub);
      const tag = el('div', 'row-tag');
      const flags = (s.args || []).filter((a) => a.startsWith('--')).slice(0, 2).join(' ');
      if (flags) tag.append(el('span', 'mono', flags));
      tag.append(el('span', 'dot ' + (!s.alive ? '' : s.busy ? 'busy' : 'idle')));
      tag.append(el('span', '', !s.alive ? 'Ended' : s.busy ? 'Working' : 'Idle'));
      li.append(main, tag);
      const open = () => openSession(s.id);
      li.addEventListener('click', open);
      li.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } });
      ul.append(li);
    }
    if (current && !sessions.some((s) => s.id === current)) closeSession();
  }

  function openSession(id) {
    current = id;
    msgs = []; busy = false;
    $('chat-pane').hidden = false;
    document.querySelector('.shell').classList.add('in-chat');
    const view = $('chat-view');
    view.textContent = '';
    for (let i = 0; i < 3; i++) view.append(el('div', 'skeleton'));
    history.replaceState(null, '', '#' + id);
    send({ t: 'sub', id });
    renderList(); updateHead();
    if (tab === 'term') setTab('term');
    $('msg').focus({ preventScroll: true });
  }

  function closeSession() {
    releaseFit();
    current = null;
    $('chat-pane').hidden = true;
    document.querySelector('.shell').classList.remove('in-chat');
    history.replaceState(null, '', location.pathname);
    send({ t: 'sub', id: null });
    renderList();
  }
  $('back-btn').addEventListener('click', closeSession);

  function updateHead() {
    const s = sessions.find((x) => x.id === current);
    if (!s) return;
    alive = s.alive;
    $('chat-title').textContent = s.title;
    $('chat-sub').textContent = s.cwd;
    $('ended').hidden = s.alive;
    $('send-btn').disabled = !s.alive;
    $('restart-btn').hidden = !s.alive;
    busy = s.busy;
    renderWorking();
  }

  // ---------- chat ----------
  const view = $('chat-view');
  const nearBottom = () => view.scrollHeight - view.scrollTop - view.clientHeight < 120;
  const toBottom = () => { view.scrollTop = view.scrollHeight; };
  view.addEventListener('scroll', () => { $('to-bottom').hidden = nearBottom(); });
  $('to-bottom').addEventListener('click', toBottom);

  function renderMarkdown(text) {
    const box = el('div');
    const parts = text.split(/```/);
    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        const code = part.replace(/^[^\n]*\n/, '');
        const pre = el('pre'); pre.append(el('code', '', code.replace(/\n$/, '')));
        const b = el('button', 'copy', 'Copy'); b.type = 'button'; b.addEventListener('click', () => copyText(code, b));
        pre.append(b); box.append(pre);
        return;
      }
      for (const para of part.split(/\n{2,}/)) {
        const t = para.trim();
        if (!t) continue;
        const lines = t.split('\n');
        if (lines.every((l) => /^\s*[-*]\s+/.test(l))) {
          const ul = el('ul'); for (const l of lines) { const li = el('li'); inline(li, l.replace(/^\s*[-*]\s+/, '')); ul.append(li); } box.append(ul);
        } else if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
          const ol = el('ol'); for (const l of lines) { const li = el('li'); inline(li, l.replace(/^\s*\d+[.)]\s+/, '')); ol.append(li); } box.append(ol);
        } else { const p = el('p'); inline(p, t.replace(/^#{1,6}\s+/gm, '')); box.append(p); }
      }
    });
    return box;
  }
  function inline(node, text) {
    const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) node.append(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      if (tok[0] === '`') node.append(el('code', '', tok.slice(1, -1)));
      else node.append(el('strong', '', tok.slice(2, -2)));
      last = m.index + tok.length;
    }
    if (last < text.length) node.append(document.createTextNode(text.slice(last)));
  }

  function messageNode(m) {
    if (m.role === 'user') return el('div', 'msg user', m.text);
    if (m.role === 'tool') { const d = el('div', 'msg tool', m.text.replace(/\s+/g, ' ')); d.title = m.text; return d; }
    const d = el('div', 'msg assistant'); d.append(renderMarkdown(m.text)); return d;
  }

  function renderChat(snap) {
    view.textContent = '';
    if (!msgs.length) view.append(el('p', 'dim', 'No messages yet. They appear here once Codex writes its first reply.'));
    else for (const m of msgs) view.append(messageNode(m));
    renderWorking();
    if (snap) toBottom();
  }
  function appendMessages(list) {
    const stick = nearBottom();
    if (view.querySelector('p.dim')) view.textContent = '';
    const w = view.querySelector('.working'); if (w) w.remove();
    for (const m of list) view.append(messageNode(m));
    renderWorking();
    if (stick) toBottom();
  }
  function renderWorking() {
    let w = view.querySelector('.working');
    if (busy && alive) {
      if (!w) { w = el('div', 'working'); w.append(el('i'), el('i'), el('i')); w.setAttribute('aria-label', 'Codex is working'); view.append(w); if (nearBottom()) toBottom(); }
    } else if (w) w.remove();
  }

  // ---------- sending ----------
  const msg = $('msg');
  const grow = () => { msg.style.height = 'auto'; msg.style.height = Math.min(msg.scrollHeight, 160) + 'px'; };
  msg.addEventListener('input', grow);
  msg.addEventListener('keydown', (e) => {
    // Enter sends on desktop; on touch keyboards Enter makes a new line.
    if (e.key === 'Enter' && !e.shiftKey && !matchMedia('(pointer: coarse)').matches) { e.preventDefault(); $('composer').requestSubmit(); }
  });
  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = msg.value.trim();
    if (!text || !current || !alive) return;
    send({ t: 'send', id: current, text });
    msg.value = ''; grow();
  });
  const KEYS = { esc: '\x1b', up: '\x1b[A', down: '\x1b[B', tab: '\t', enter: '\r', y: 'y', n: 'n', ctrlc: '\x03' };
  document.querySelectorAll('.keys button').forEach((b) => b.addEventListener('click', () => {
    if (!current || !alive) return;
    if (b.dataset.key === 'ctrlc' && !confirm('Send Ctrl+C to this Codex session?')) return;
    send({ t: 'in', id: current, d: KEYS[b.dataset.key] });
  }));
  $('restart-btn').addEventListener('click', () => {
    if (current && confirm('Restart codex and resume this chat? Use it after switching account.')) send({ t: 'restart', id: current });
  });

  // ---------- terminal ----------
  let pendingSnap = null;
  const termTheme = () => (root.dataset.theme === 'light'
    ? { background: '#ffffff', foreground: '#1d1d1f', cursor: '#1d1d1f', selectionBackground: '#cfe8d8' }
    : { background: '#000000', foreground: '#f5f5f7', cursor: '#22c55e', selectionBackground: '#1f3a2a' });
  function ensureTerm() {
    if (term) return;
    term = new Terminal({ fontFamily: '"JetBrains Mono", Consolas, monospace', fontSize: 12, theme: termTheme(), scrollback: 4000, allowProposedApi: true });
    fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($('term'));
    term.onData((d) => { if (current && alive) send({ t: 'in', id: current, d }); });
    termReady = true;
    if (pendingSnap) { applySnap(pendingSnap); pendingSnap = null; }
  }
  function applySnap(m) { term.reset(); sizeTerm(m.cols, m.rows); term.write(m.buffer); }
  // With "fit" on the font stays readable and the PC window is resized to our screen;
  // with it off we show the PC size and shrink the font to fit the width.
  function sizeTerm(cols, rows) {
    const scaled = !fitted;
    $('term-view').classList.toggle('scaled', scaled);
    if (scaled) {
      const w = $('term-view').clientWidth - 8;
      term.options.fontSize = Math.max(5, Math.min(15, Math.floor((w / (cols * 0.6)) * 10) / 10));
    } else term.options.fontSize = 12;
    term.resize(cols, rows);
  }
  function requestFit() {
    if (!current || !alive || tab !== 'term' || !fitOn || !termReady) return;
    term.options.fontSize = 12;
    $('term-view').classList.remove('scaled');
    const d = fit.proposeDimensions();
    if (!d || !d.cols || !d.rows) return;
    fitted = true;
    send({ t: 'fit', id: current, cols: d.cols, rows: d.rows });
  }
  function releaseFit() {
    if (fitted && current) send({ t: 'unfit', id: current });
    fitted = false;
  }
  let fitTimer = null;
  const refit = () => { clearTimeout(fitTimer); fitTimer = setTimeout(() => { if (tab !== 'term') return; if (fitOn) requestFit(); else { const s = sessions.find((x) => x.id === current); if (termReady && s) sizeTerm(s.cols, s.rows); } }, 250); };
  addEventListener('resize', refit);
  if (window.visualViewport) visualViewport.addEventListener('resize', refit);
  addEventListener('pagehide', releaseFit);

  function setTab(name) {
    tab = name;
    $('tab-chat').setAttribute('aria-selected', String(name === 'chat'));
    $('tab-term').setAttribute('aria-selected', String(name === 'term'));
    $('chat-view').hidden = name !== 'chat';
    $('term-view').hidden = name !== 'term';
    $('fit-btn').hidden = name !== 'term';
    $('to-bottom').hidden = true;
    if (name === 'term') {
      ensureTerm();
      send({ t: 'sub', id: current });
      requestFit();
    } else { releaseFit(); toBottom(); }
  }
  $('tab-chat').addEventListener('click', () => setTab('chat'));
  $('tab-term').addEventListener('click', () => setTab('term'));
  $('fit-btn').setAttribute('aria-pressed', String(fitOn));
  $('fit-btn').addEventListener('click', () => {
    fitOn = !fitOn;
    localStorage.setItem('cr-fit', fitOn ? '1' : '0');
    $('fit-btn').setAttribute('aria-pressed', String(fitOn));
    if (fitOn) requestFit(); else { releaseFit(); send({ t: 'sub', id: current }); }
  });

  // ---------- accounts ----------
  function acctLabel(a) { return a.alias || a.name || a.email || 'Account ' + a.number; }
  function renderAccountBtn() {
    const a = accounts.accounts.find((x) => x.active);
    $('acct-btn').textContent = a ? acctLabel(a) : 'Account';
  }
  function bar(label, w) {
    const b = el('div', 'bar');
    if (!w) { b.textContent = label + ': no data'; return b; }
    b.append(document.createTextNode(label + ' ' + Math.round(w.usedPercent) + '% used'));
    const t = el('div', 'bar-track'); const f = el('div', 'bar-fill' + (w.usedPercent >= 85 ? ' hot' : ''));
    f.style.width = Math.min(100, w.usedPercent) + '%'; t.append(f); b.append(t);
    return b;
  }
  function renderAccounts() {
    const ul = $('acct-list');
    ul.textContent = '';
    $('acct-error').hidden = !accounts.error;
    if (accounts.error) $('acct-error').textContent = accounts.error;
    for (const a of accounts.accounts) {
      const li = el('li', 'acct' + (a.active ? ' active' : ''));
      const top = el('div', 'acct-top');
      const left = el('div'); left.append(el('div', 'acct-name', acctLabel(a)), el('div', 'acct-meta', [a.plan, a.email && a.email !== acctLabel(a) ? a.email : null].filter(Boolean).join(' · ')));
      const btn = el('button', 'pill', a.active ? 'Active' : 'Switch'); btn.type = 'button'; btn.disabled = a.active;
      btn.addEventListener('click', () => switchAccount(a.key, btn));
      top.append(left, btn);
      const bars = el('div', 'bars'); bars.append(bar('5h', a.primary), bar('Week', a.secondary));
      li.append(top, bars); ul.append(li);
    }
  }
  async function switchAccount(key, btn) {
    btn.textContent = 'Switching'; btn.disabled = true;
    const r = await fetch('/api/accounts/switch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { accounts = j; renderAccountBtn(); renderAccounts(); }
    else { $('acct-error').textContent = j.error || 'Switch failed.'; $('acct-error').hidden = false; renderAccounts(); }
  }
  $('acct-btn').addEventListener('click', async () => {
    $('acct-dialog').showModal();
    renderAccounts();
    const j = await fetch('/api/accounts?live=1').then((r) => r.json()).catch(() => null);
    if (j && j.t) { accounts = j; renderAccountBtn(); renderAccounts(); }
  });
  $('acct-close').addEventListener('click', () => $('acct-dialog').close());
  $('acct-dialog').addEventListener('click', (e) => { if (e.target === $('acct-dialog')) $('acct-dialog').close(); });

  // ---------- copy ----------
  async function copyText(text, btn) {
    try { await navigator.clipboard.writeText(text); }
    catch { const t = el('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }
    const old = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => (btn.textContent = old), 1400);
  }
  document.querySelectorAll('[data-copy]').forEach((b) => b.addEventListener('click', () => copyText(b.dataset.copy, b)));

  // ---------- boot ----------
  fetch('/api/me').then((r) => r.json()).then((j) => {
    if (j.authed) {
      showApp();
      const id = location.hash.slice(1);
      if (id) { const t = setInterval(() => { if (sessions.some((s) => s.id === id)) { clearInterval(t); openSession(id); } }, 200); setTimeout(() => clearInterval(t), 4000); }
    } else showLogin();
  }).catch(showLogin);
})();
