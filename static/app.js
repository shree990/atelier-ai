/* Atelier student chatbot — vanilla ES6+ frontend */
const $ = (s) => document.querySelector(s);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
const MODES = { tutor: 'Concept Tutor', exam: 'Exam Notes', quiz: 'Quiz Me', math: 'Step-by-Step Math' };
const STARTERS = [
  'Explain how backpropagation works, with a small numeric example.',
  'Make exam notes on the causes of the French Revolution.',
  'Quiz me on Python list comprehensions.',
  'Solve $2x^2 - 5x - 3 = 0$ step by step.',
];

let sessions = store.get('sessions', []);
let activeId = store.get('active', null);
let mode = store.get('mode', 'tutor');
let provider = store.get('provider', 'gemini');
let controller = null;

const el = {
  app: $('#app'), col: $('#col'), stream: $('#stream'), input: $('#input'), send: $('#send'), stop: $('#stop'),
  threads: $('#threads'), provider: $('#provider'), crumb: $('#crumb'), modeTag: $('#modeTag'),
  docChip: $('#docChip'), notice: $('#notice'), file: $('#file'),
};
marked.setOptions({ gfm: true, breaks: false });

/* ---------- Utilities ---------- */
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const active = () => sessions.find((s) => s.id === activeId);
const time = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const flash = (btn, text, ms = 1400) => { const old = btn.textContent; btn.textContent = text; setTimeout(() => (btn.textContent = old), ms); };
const copyText = async (t, btn) => { try { await navigator.clipboard.writeText(t); flash(btn, 'Copied'); } catch { flash(btn, 'Failed'); } };

// Save to localStorage immediately and to SQLite (best effort)
function persist(s) {
  s.updated = Date.now();
  store.set('sessions', sessions);
  store.set('active', activeId);
  fetch(`/api/sessions/${s.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) }).catch(() => {});
}

/* ---------- Markdown + code + math ---------- */
function renderMarkdown(target, text) {
  target.innerHTML = DOMPurify.sanitize(marked.parse(text));
  target.querySelectorAll('pre').forEach((pre) => {
    const code = pre.querySelector('code');
    if (code) hljs.highlightElement(code);
    const b = document.createElement('button');
    b.className = 'copy-code'; b.textContent = 'Copy';
    b.onclick = () => copyText(code ? code.innerText : pre.innerText, b);
    pre.appendChild(b);
  });
  try {
    renderMathInElement(target, {
      delimiters: [
        { left: '$$', right: '$$', display: true }, { left: '\\[', right: '\\]', display: true },
        { left: '$', right: '$', display: false }, { left: '\\(', right: '\\)', display: false },
      ],
      throwOnError: false, ignoredTags: ['script', 'style', 'textarea', 'pre', 'code'],
    });
  } catch { /* partial math while streaming */ }
}

/* ---------- Rendering ---------- */
function messageNode(m) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${m.role === 'user' ? 'user' : 'bot'}`;
  const bubble = document.createElement('div'); bubble.className = 'bubble';
  const body = document.createElement('div');
  if (m.role === 'user') body.textContent = m.content;
  else { body.className = 'md'; m.content ? renderMarkdown(body, m.content) : (body.innerHTML = '<span class="typing"><i></i><i></i><i></i></span>'); }
  bubble.appendChild(body);
  const meta = document.createElement('div'); meta.className = 'meta';
  const stamp = document.createElement('span'); stamp.textContent = time(m.ts);
  const copy = document.createElement('button'); copy.className = 'copy-msg'; copy.textContent = 'Copy';
  copy.onclick = () => copyText(m.content, copy);
  meta.append(stamp, copy);
  wrap.append(bubble, meta);
  wrap._body = body;
  return wrap;
}

function renderChat() {
  const s = active();
  el.col.innerHTML = '';
  el.crumb.textContent = s ? s.title : 'New study session';
  if (!s || !s.messages.length) {
    const w = document.createElement('div'); w.className = 'welcome';
    w.innerHTML = '<h1>What are we studying today?</h1><p>Pick a study mode, upload your lecture notes as a PDF, and ask anything. Answers stream in with formatted math and code.</p>';
    const g = document.createElement('div'); g.className = 'starters';
    STARTERS.forEach((t) => { const b = document.createElement('button'); b.className = 'starter'; b.textContent = t; b.onclick = () => { el.input.value = t; send(); }; g.appendChild(b); });
    w.appendChild(g); el.col.appendChild(w);
  } else s.messages.forEach((m) => el.col.appendChild(messageNode(m)));
  renderDocChip();
  el.stream.scrollTop = el.stream.scrollHeight;
}

function renderThreads() {
  el.threads.innerHTML = '';
  if (!sessions.length) { el.threads.innerHTML = '<div class="empty-threads">Your sessions will appear here.</div>'; return; }
  [...sessions].sort((a, b) => b.updated - a.updated).forEach((s) => {
    const row = document.createElement('div');
    row.className = 'thread' + (s.id === activeId ? ' on' : ''); row.tabIndex = 0;
    row.innerHTML = '<span></span><button title="Delete session" aria-label="Delete session">✕</button>';
    row.querySelector('span').textContent = s.title;
    row.onclick = () => openSession(s.id);
    row.onkeydown = (e) => { if (e.key === 'Enter') openSession(s.id); };
    row.querySelector('button').onclick = (e) => { e.stopPropagation(); deleteSession(s.id); };
    el.threads.appendChild(row);
  });
}

function renderControls() {
  document.querySelectorAll('.pill').forEach((p) => p.classList.toggle('on', p.dataset.mode === mode));
  el.modeTag.textContent = MODES[mode];
}

function renderDocChip() {
  const s = active();
  if (s && s.docId) {
    el.docChip.hidden = false;
    el.docChip.innerHTML = '<span>Notes:</span><b></b><span></span><button aria-label="Remove notes" title="Remove notes">✕</button>';
    el.docChip.querySelector('b').textContent = s.docName;
    el.docChip.children[2].textContent = `${s.docPages} pages`;
    el.docChip.querySelector('button').onclick = () => { s.docId = null; persist(s); renderDocChip(); };
  } else el.docChip.hidden = true;
}

function showNotice(text) { el.notice.textContent = text; el.notice.hidden = !text; }

/* ---------- Sessions ---------- */
function newSession() {
  if (controller) controller.abort();
  const s = { id: uid(), title: 'New study session', messages: [], docId: null, updated: Date.now() };
  sessions.unshift(s); activeId = s.id;
  persist(s); renderThreads(); renderChat(); showNotice(''); closeSidebarOnMobile(); el.input.focus();
}
function openSession(id) {
  if (controller) controller.abort();
  activeId = id; store.set('active', id); renderThreads(); renderChat(); showNotice(''); closeSidebarOnMobile();
}
function deleteSession(id) {
  sessions = sessions.filter((s) => s.id !== id);
  fetch(`/api/sessions/${id}`, { method: 'DELETE' }).catch(() => {});
  if (activeId === id) activeId = sessions[0]?.id ?? null;
  store.set('sessions', sessions); store.set('active', activeId);
  renderThreads(); renderChat();
}

/* ---------- Send + stream (SSE over fetch) ---------- */
function setStreaming(on) {
  el.send.hidden = on; el.stop.hidden = !on; el.input.disabled = on;
  if (!on) el.input.focus();
}

async function send() {
  const text = el.input.value.trim();
  if (!text || controller) return;
  if (!active()) newSession();
  const s = active();
  const history = s.messages.map(({ role, content }) => ({ role, content }));
  s.messages.push({ role: 'user', content: text, ts: Date.now() });
  if (s.title === 'New study session') s.title = text.slice(0, 44);
  const reply = { role: 'assistant', content: '', ts: Date.now() };
  s.messages.push(reply);
  el.input.value = ''; autosize(); showNotice('');
  renderThreads(); renderChat();

  const body = el.col.lastElementChild._body;
  controller = new AbortController(); setStreaming(true);
  let pending = false;
  const paint = () => { if (pending) return; pending = true; setTimeout(() => { pending = false; renderMarkdown(body, reply.content); el.stream.scrollTop = el.stream.scrollHeight; }, 60); };

  try {
    const res = await fetch('/api/chat/stream', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ message: text, model_provider: provider, study_mode: mode, doc_id: s.docId, history }),
    });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || `Server error ${res.status}`);
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const events = buf.split('\n\n'); buf = events.pop();
      for (const ev of events) {
        const line = ev.trim(); if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim(); if (data === '[DONE]') continue;
        const j = JSON.parse(data);
        if (j.token) { reply.content += j.token; paint(); }
        if (j.notice) showNotice(j.notice);
        if (j.error) { reply.content += `\n\n<span class="err">${j.error}</span>`; paint(); }
      }
    }
  } catch (e) {
    if (e.name !== 'AbortError') reply.content += `\n\n<span class="err">${e.message}</span>`;
  } finally {
    controller = null; setStreaming(false);
    if (!reply.content) s.messages.pop();
    renderMarkdown(body, reply.content || '*Generation stopped.*');
    persist(s); renderThreads();
  }
}

/* ---------- PDF upload ---------- */
async function uploadPdf(file) {
  if (!file) return;
  if (!active()) newSession();
  const s = active();
  showNotice(`Reading ${file.name}…`);
  const fd = new FormData(); fd.append('file', file);
  try {
    const res = await fetch('/api/upload-pdf', { method: 'POST', body: fd });
    const j = await res.json();
    if (!res.ok) throw new Error(j.detail || 'Upload failed');
    Object.assign(s, { docId: j.doc_id, docName: j.name, docPages: j.pages });
    persist(s); renderDocChip(); showNotice(`Ready: ${j.pages} pages read. ${j.summary}`);
  } catch (e) { showNotice(e.message); }
  el.file.value = '';
}

/* ---------- UI wiring ---------- */
function autosize() { el.input.style.height = 'auto'; el.input.style.height = Math.min(el.input.scrollHeight, 200) + 'px'; }
function closeSidebarOnMobile() { if (innerWidth <= 820) el.app.classList.add('collapsed'); }
function applyTheme(t) {
  document.documentElement.dataset.theme = t; store.set('theme', t);
  $('#theme').textContent = t === 'dark' ? 'Switch to light' : 'Switch to dark';
  $('#hljs-dark').disabled = t !== 'dark'; $('#hljs-light').disabled = t === 'dark';
}

async function loadProviders() {
  let info = {};
  try { info = await (await fetch('/api/providers')).json(); } catch { /* offline */ }
  const names = { gemini: 'Gemini', deepseek: 'DeepSeek', openai: 'OpenAI' };
  el.provider.innerHTML = '';
  Object.keys(names).forEach((k) => {
    const o = document.createElement('option'); o.value = k;
    o.textContent = `${names[k]} · ${info[k]?.model ?? ''}${info[k] && !info[k].available ? ' (no key)' : ''}`;
    el.provider.appendChild(o);
  });
  const firstOk = Object.keys(info).find((k) => info[k].available);
  if (!info[provider]?.available && firstOk) provider = firstOk;
  el.provider.value = provider;
}

async function syncFromServer() {
  try {
    const remote = await (await fetch('/api/sessions')).json();
    const byId = new Map(sessions.map((s) => [s.id, s]));
    remote.forEach((r) => { const l = byId.get(r.id); if (!l || (r.updated || 0) > (l.updated || 0)) byId.set(r.id, r); });
    sessions = [...byId.values()];
    store.set('sessions', sessions);
  } catch { /* keep localStorage copy */ }
}

el.input.addEventListener('input', autosize);
el.input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
el.send.onclick = send;
el.stop.onclick = () => controller && controller.abort();
$('#newChat').onclick = newSession;
$('#attach').onclick = () => el.file.click();
el.file.onchange = () => uploadPdf(el.file.files[0]);
$('#collapse').onclick = () => el.app.classList.add('collapsed');
$('#openSide').onclick = () => el.app.classList.remove('collapsed');
$('#scrim').onclick = () => el.app.classList.add('collapsed');
$('#theme').onclick = () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
el.provider.onchange = () => { provider = el.provider.value; store.set('provider', provider); };
$('#pills').onclick = (e) => { const p = e.target.closest('.pill'); if (!p) return; mode = p.dataset.mode; store.set('mode', mode); renderControls(); };

(async function init() {
  applyTheme(store.get('theme', matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'));
  if (innerWidth <= 820) el.app.classList.add('collapsed');
  renderControls();
  await Promise.all([loadProviders(), syncFromServer()]);
  if (!sessions.find((s) => s.id === activeId)) activeId = sessions[0]?.id ?? null;
  renderThreads(); renderChat();
})();