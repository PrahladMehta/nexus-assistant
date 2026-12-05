// Jarvis chat UI — served by the API itself (same origin, HttpOnly session cookie).
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const icon = (name) => {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
};
const timeLabel = (iso) => {
  const d = iso ? new Date(iso) : new Date();
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
};

// ── Theme ───────────────────────────────────────────────────────────
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
}
applyTheme(
  localStorage.getItem('jarvis-theme') ??
    (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark'),
);

const state = {
  user: null,
  conversations: [],
  currentId: null,
  busy: false,
  registering: false,
};

const WAITING = new Set(['queued', 'planning', 'running']);

// ── API ─────────────────────────────────────────────────────────────
class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json', ...headers } : headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return null;
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = json.error ?? {};
    if (res.status === 401 && !path.startsWith('/auth/')) showAuth();
    const detail = err.details?.[0]?.message;
    throw new ApiError(
      res.status,
      err.code ?? 'ERROR',
      detail ? `${err.message}: ${detail}` : (err.message ?? `Request failed (${res.status})`),
    );
  }
  return json;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toast(text, ms = 3500) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// ── Markdown (escape first, then a small safe subset) ──────────────
function escapeHtml(s) {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    )
    .replace(
      /(^|[\s(])(https?:\/\/[^\s<)]+)/g,
      '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>',
    );
}

function renderMarkdown(src) {
  const lines = escapeHtml(src).split('\n');
  const out = [];
  let para = [];
  let list = null; // { tag, items }
  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join('<br>'))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list)
      out.push(
        `<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`,
      );
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('```')) {
      flushPara();
      flushList();
      const code = [];
      while (++i < lines.length && !lines[i].startsWith('```')) code.push(lines[i]);
      out.push(`<pre><code>${code.join('\n')}</code></pre>`);
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*•]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      flushList();
      out.push(`<h3>${inline(heading[2])}</h3>`);
    } else if (ul || ol) {
      flushPara();
      const tag = ul ? 'ul' : 'ol';
      if (list && list.tag !== tag) flushList();
      list ??= { tag, items: [] };
      list.items.push((ul ?? ol)[1]);
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return out.join('');
}

// ── Auth ────────────────────────────────────────────────────────────
function showAuth() {
  $('app').hidden = true;
  $('auth').hidden = false;
}

function setAuthMode(registering) {
  state.registering = registering;
  $('name-field').hidden = !registering;
  $('auth-heading').textContent = registering ? 'Create your account' : 'Welcome back';
  $('auth-subtitle').textContent = registering
    ? 'Set up your personal assistant in seconds'
    : 'Sign in to your assistant';
  $('auth-submit').textContent = registering ? 'Create account' : 'Sign in';
  $('auth-switch-text').textContent = registering ? 'Have an account?' : 'No account?';
  $('auth-switch').textContent = registering ? 'Sign in' : 'Create one';
  $('auth-form').password.autocomplete = registering ? 'new-password' : 'current-password';
  $('auth-error').hidden = true;
}

$('auth-switch').addEventListener('click', () => setAuthMode(!state.registering));

$('auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.currentTarget;
  const btn = $('auth-submit');
  btn.disabled = true;
  $('auth-error').hidden = true;
  try {
    const body = { email: f.email.value, password: f.password.value };
    if (state.registering) {
      if (f.displayName.value.trim()) body.displayName = f.displayName.value.trim();
      body.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    }
    const res = await api(state.registering ? '/auth/register' : '/auth/login', {
      method: 'POST',
      body,
    });
    f.password.value = '';
    await enterApp(res.data.user);
  } catch (err) {
    $('auth-error').textContent = err.message;
    $('auth-error').hidden = false;
  } finally {
    btn.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  state.user = null;
  state.currentId = null;
  setAuthMode(false);
  showAuth();
});

async function enterApp(user) {
  state.user = user;
  const name = user.displayName || user.email;
  $('me-name').textContent = name;
  $('me-avatar').textContent = name.trim()[0]?.toUpperCase() ?? '?';
  const hour = new Date().getHours();
  const first = (user.displayName || '').trim().split(/\s+/)[0];
  $('greeting').textContent =
    `${hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'}${first ? `, ${first}` : ''}`;
  $('auth').hidden = true;
  $('app').hidden = false;
  await Promise.all([loadConversations(), loadIntegrations(), loadLlmKeys()]);
  const params = new URLSearchParams(location.search);
  if (params.get('integration')) {
    toast(`${params.get('integration')} connection: ${params.get('status')}`);
    history.replaceState(null, '', location.pathname);
    // Just connected Notion without a folder (no template copy): ask for one right away.
    const notion = state.integrations?.find((i) => i.provider === 'notion');
    if (
      params.get('integration') === 'notion' &&
      params.get('status') === 'connected' &&
      notion?.status === 'connected' &&
      !notion.settings?.rootPage
    ) {
      openFolderDialog();
    }
  }
  const wanted = location.hash.slice(1);
  if (wanted && state.conversations.some((c) => c.id === wanted)) await openConversation(wanted);
  else newChat();
  $('input').focus();
}

// ── Sidebar ─────────────────────────────────────────────────────────
function titleOf(c) {
  return c.title || 'Untitled chat';
}

function dayBucket(iso) {
  const d = new Date(iso);
  const today = new Date();
  const diff = Math.floor((today.setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 864e5);
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'Previous 7 days';
  return 'Older';
}

async function loadConversations() {
  const res = await api('/conversations?limit=50');
  state.conversations = res.data;
  renderConversations();
}

function renderConversations() {
  const nav = $('conversations');
  nav.replaceChildren();
  let bucket = null;
  const q = $('search').value.trim().toLowerCase();
  const list = q
    ? state.conversations.filter((c) => titleOf(c).toLowerCase().includes(q))
    : state.conversations;
  if (!list.length) {
    nav.append(el('div', 'nothing', q ? 'No chats match your search' : 'No chats yet'));
    return;
  }
  for (const c of list) {
    const b = dayBucket(c.lastMessageAt);
    if (b !== bucket) {
      nav.append(el('div', 'section', b));
      bucket = b;
    }
    const btn = el('button', c.id === state.currentId ? 'active' : '');
    btn.append(icon('chat'), el('span', '', titleOf(c)));
    btn.title = titleOf(c);
    btn.addEventListener('click', () => {
      closeSidebar();
      if (!state.busy) openConversation(c.id);
    });
    nav.append(btn);
  }
}

async function loadIntegrations() {
  const box = $('integrations');
  try {
    const res = await api('/integrations');
    state.integrations = res.data.integrations;
    box.replaceChildren();
    for (const i of res.data.integrations) {
      const row = el('div', 'integration');
      const mark = el('span', 'mark', (i.label || i.provider || '?').trim()[0].toUpperCase());
      mark.append(
        el(
          'span',
          `dot ${i.status === 'connected' ? 'connected' : i.status === 'error' ? 'error' : ''}`,
        ),
      );
      row.append(mark);
      const name = el('span', 'name', i.label);
      name.title =
        i.account ??
        (i.status === 'connected' || i.available
          ? i.status.replace('_', ' ')
          : 'not configured on the server');
      row.append(name);
      const actions = el('span', 'actions');
      row.append(actions);
      if (i.status === 'connected' && i.provider === 'notion') {
        // Notion is only usable once a Jarvis folder is chosen.
        const folder = i.settings?.rootPage;
        name.title = folder
          ? `${i.account ?? 'Notion'} · folder: ${folder.title || 'Jarvis folder'}`
          : 'Choose the folder Jarvis may use';
        const b = el('button', folder ? '' : 'warn', folder ? 'Folder' : 'Set folder');
        b.addEventListener('click', openFolderDialog);
        actions.append(b);
      } else if (i.status === 'connected') {
        actions.append(el('span', 'pill on', 'On'));
      } else if (i.available) {
        const b = el('button', '', i.status === 'error' ? 'Reconnect' : 'Connect');
        b.addEventListener('click', () => {
          const returnTo = `${location.origin}/`;
          location.href = `/api/integrations/${i.provider}/connect?redirect=1&returnTo=${encodeURIComponent(returnTo)}`;
        });
        actions.append(b);
      } else {
        actions.append(el('span', 'pill', 'Off'));
      }
      // Connections from server config (.env) come back on restart, so only explain them.
      if (i.viaEnv) name.title += ' · set up in the server config (.env)';
      else if (i.status === 'connected' || i.status === 'error')
        actions.append(disconnectButton(i));
      box.append(row);
    }
  } catch {
    box.replaceChildren(el('div', 'muted small', 'Unavailable'));
  }
}

/** Two-step "×" → "Disconnect?" button (no browser confirm dialog). */
function disconnectButton(i) {
  const b = el('button', 'icon-only');
  b.append(icon('x'));
  b.title = `Disconnect ${i.label}`;
  b.setAttribute('aria-label', `Disconnect ${i.label}`);
  let armed = false;
  let timer;
  b.addEventListener('click', async () => {
    if (!armed) {
      armed = true;
      b.classList.add('danger');
      b.replaceChildren(document.createTextNode('Disconnect?'));
      timer = setTimeout(() => {
        armed = false;
        b.classList.remove('danger');
        b.replaceChildren(icon('x'));
      }, 4000);
      return;
    }
    clearTimeout(timer);
    b.disabled = true;
    try {
      await api(`/integrations/${i.provider}`, { method: 'DELETE' });
      toast(`${i.label} disconnected`);
    } catch (err) {
      toast(err.message);
    }
    await loadIntegrations();
  });
  return b;
}

// ── Notion folder (the only pages Jarvis may use) ───────────────────
async function openFolderDialog() {
  const list = $('folder-list');
  const current = state.integrations?.find((i) => i.provider === 'notion')?.settings?.rootPage;
  list.replaceChildren(el('div', 'muted small', 'Loading your shared pages…'));
  $('folder-link').value = '';
  $('folder-error').hidden = true;
  $('folder-save').disabled = false;
  $('folder-dialog').showModal();
  try {
    const res = await api('/notion/shared-pages');
    list.replaceChildren();
    if (!res.data.pages.length) {
      list.append(el('div', 'muted small', 'No pages are shared with Jarvis yet.'));
    }
    for (const p of res.data.pages) {
      const label = el('label');
      const input = el('input');
      input.type = 'radio';
      input.name = 'folder';
      input.value = p.id;
      input.checked = current?.id === p.id;
      input.addEventListener('change', () => ($('folder-link').value = ''));
      label.append(input, el('span', '', p.title || 'Untitled'));
      if (!p.topLevel) label.append(el('span', 'sub', 'inside another page'));
      list.append(label);
    }
  } catch (err) {
    list.replaceChildren(el('div', 'muted small', err.message));
  }
}

$('folder-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const link = $('folder-link').value.trim();
  const picked = document.querySelector('#folder-list input:checked')?.value;
  const page = link || picked;
  if (!page) {
    $('folder-error').textContent = 'Pick a page or paste a link.';
    $('folder-error').hidden = false;
    return;
  }
  $('folder-save').disabled = true;
  try {
    const res = await api('/notion/folder', { method: 'PUT', body: { page } });
    $('folder-dialog').close();
    toast(`Jarvis will use “${res.data.folder.title || 'Untitled'}” in Notion`);
    await loadIntegrations();
  } catch (err) {
    $('folder-error').textContent = err.message;
    $('folder-error').hidden = false;
  } finally {
    $('folder-save').disabled = false;
  }
});
$('folder-cancel').addEventListener('click', () => $('folder-dialog').close());

// ── AI provider keys (bring your own key) ───────────────────────────
const keyState = { providers: [], keys: [], required: true, editing: null };

async function loadLlmKeys() {
  const box = $('llm-keys');
  try {
    const res = await api('/llm-keys');
    Object.assign(keyState, res.data);
    renderLlmKeys();
  } catch {
    box.replaceChildren(el('div', 'muted small', 'Unavailable'));
  }
}

function renderLlmKeys() {
  const box = $('llm-keys');
  box.replaceChildren();
  for (const p of keyState.providers) {
    const key = keyState.keys.find((k) => k.provider === p.id);
    const row = el('div', `integration llm ${key && !key.active ? 'inactive' : ''}`);
    const mark = el('span', 'mark', p.label.trim()[0].toUpperCase());
    mark.append(el('span', `dot ${key?.active ? 'connected' : ''}`));
    const name = el('span', 'name', p.label);
    name.title = key
      ? `Key …${key.keyHint} · ${key.plannerModel} / ${key.fastModel}`
      : 'No key added';
    row.append(mark, name);
    const actions = el('span', 'actions');
    if (key?.active) actions.append(el('span', 'pill on', 'In use'));
    else if (key) {
      const use = el('button', '', 'Use');
      use.addEventListener('click', () => activateLlmKey(p.id));
      actions.append(use);
    }
    const edit = el('button', '', key ? 'Edit' : 'Add key');
    edit.addEventListener('click', () => openKeyDialog(p, key));
    actions.append(edit);
    row.append(actions);
    box.append(row);
  }
  if (keyState.required && !keyState.keys.length) {
    box.append(el('div', 'muted small', 'Add your own key to start chatting.'));
  }
}

function openKeyDialog(provider, key) {
  keyState.editing = provider.id;
  $('key-title').textContent = `${key ? 'Update' : 'Add'} ${provider.label} key`;
  $('key-link').href = provider.keyUrl;
  $('key-input').value = '';
  $('key-input').placeholder = key
    ? `Saved key …${key.keyHint} (leave empty to keep)`
    : 'Paste your key';
  $('key-planner').value = key?.plannerModel ?? provider.defaults.planner;
  $('key-fast').value = key?.fastModel ?? provider.defaults.fast;
  $('key-remove').hidden = !key;
  $('key-error').hidden = true;
  $('key-save').disabled = false;
  $('key-save').textContent = 'Save';
  $('key-dialog').showModal();
  $('key-input').focus();
}

async function activateLlmKey(provider) {
  try {
    const res = await api(`/llm-keys/${provider}/activate`, { method: 'POST' });
    keyState.keys = res.data.keys;
    renderLlmKeys();
  } catch (err) {
    toast(err.message);
  }
}

$('key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const provider = keyState.editing;
  const body = {
    plannerModel: $('key-planner').value.trim() || undefined,
    fastModel: $('key-fast').value.trim() || undefined,
  };
  const apiKey = $('key-input').value.trim();
  if (apiKey) body.apiKey = apiKey;
  $('key-save').disabled = true;
  $('key-save').textContent = 'Checking…';
  $('key-error').hidden = true;
  try {
    const res = await api(`/llm-keys/${provider}`, { method: 'PUT', body });
    keyState.keys = res.data.keys;
    renderLlmKeys();
    $('key-dialog').close();
    toast(`${res.data.key.label} key saved`);
  } catch (err) {
    $('key-error').textContent = err.message;
    $('key-error').hidden = false;
  } finally {
    $('key-input').value = '';
    $('key-save').disabled = false;
    $('key-save').textContent = 'Save';
  }
});
$('key-cancel').addEventListener('click', () => $('key-dialog').close());
$('key-remove').addEventListener('click', async () => {
  // Two-step confirm inside the dialog (no browser confirm()).
  const btn = $('key-remove');
  if (btn.dataset.confirm !== '1') {
    btn.dataset.confirm = '1';
    btn.textContent = 'Click again to remove';
    setTimeout(() => {
      btn.dataset.confirm = '';
      btn.textContent = 'Remove key';
    }, 4000);
    return;
  }
  btn.dataset.confirm = '';
  btn.textContent = 'Remove key';
  try {
    const res = await api(`/llm-keys/${keyState.editing}`, { method: 'DELETE' });
    keyState.keys = res.data.keys;
    renderLlmKeys();
    $('key-dialog').close();
  } catch (err) {
    $('key-error').textContent = err.message;
    $('key-error').hidden = false;
  }
});

const sidebar = $('sidebar');
const closeSidebar = () => {
  sidebar.classList.remove('open');
  $('scrim').hidden = true;
};
$('open-sidebar').addEventListener('click', () => {
  sidebar.classList.add('open');
  $('scrim').hidden = false;
});
$('close-sidebar').addEventListener('click', closeSidebar);
$('scrim').addEventListener('click', closeSidebar);
for (const id of ['new-chat', 'head-new-chat']) {
  $(id).addEventListener('click', () => {
    closeSidebar();
    if (!state.busy) newChat();
  });
}
$('search').addEventListener('input', renderConversations);
$('theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  applyTheme(next);
  localStorage.setItem('jarvis-theme', next);
});

// ── Messages ────────────────────────────────────────────────────────
const messagesEl = $('messages');
const emptyEl = $('empty');

const toBottomBtn = $('to-bottom');

function scrollDown() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

messagesEl.addEventListener('scroll', () => {
  const away = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  toBottomBtn.hidden = away < 160;
});
toBottomBtn.addEventListener('click', () => {
  messagesEl.scrollTo({ top: messagesEl.scrollHeight, behavior: 'smooth' });
});

async function copyText(text, btn, label) {
  try {
    await navigator.clipboard.writeText(text);
    btn.replaceChildren(icon('check'), el('span', '', 'Copied'));
  } catch {
    toast('Could not copy to the clipboard');
    return;
  }
  setTimeout(() => btn.replaceChildren(icon('copy'), el('span', '', label)), 1500);
}

/** Renders markdown into a bubble and adds a copy button to each code block. */
function renderInto(bubble, text) {
  bubble.innerHTML = renderMarkdown(text);
  for (const pre of bubble.querySelectorAll('pre')) {
    const b = el('button', 'copy-code');
    b.type = 'button';
    b.append(icon('copy'), el('span', '', 'Copy'));
    b.addEventListener('click', () => copyText(pre.querySelector('code').textContent, b, 'Copy'));
    pre.append(b);
  }
}

function addMessage(role, content, createdAt) {
  emptyEl.hidden = true;
  const row = el('div', `msg ${role}`);
  const bubble = el('div', 'bubble');
  if (role === 'assistant') {
    row.append(el('span', 'logo', 'J'));
    const body = el('div', 'msg-body');
    const meta = el('div', 'msg-meta', 'Jarvis');
    meta.append(el('time', '', timeLabel(createdAt)));
    renderInto(bubble, content);
    const actions = el('div', 'msg-actions');
    const copy = el('button');
    copy.type = 'button';
    copy.append(icon('copy'), el('span', '', 'Copy'));
    copy.addEventListener('click', () => copyText(row.dataset.text ?? '', copy, 'Copy'));
    actions.append(copy);
    body.append(meta, bubble, actions);
    row.append(body);
    row.dataset.text = content;
  } else {
    bubble.textContent = content;
    row.append(bubble);
    if (role === 'user') row.append(el('time', '', timeLabel(createdAt)));
  }
  messagesEl.append(row);
  scrollDown();
  return row;
}

function clearMessages() {
  for (const n of [...messagesEl.children]) if (n !== emptyEl) n.remove();
}

function newChat() {
  state.currentId = null;
  history.replaceState(null, '', location.pathname + location.search);
  $('chat-title').textContent = 'New chat';
  clearMessages();
  emptyEl.hidden = false;
  renderConversations();
  $('input').focus();
}

async function openConversation(id) {
  state.currentId = id;
  history.replaceState(null, '', `#${id}`);
  const c = state.conversations.find((x) => x.id === id);
  $('chat-title').textContent = c ? titleOf(c) : 'Chat';
  renderConversations();
  clearMessages();
  emptyEl.hidden = true;
  try {
    const res = await api(`/conversations/${id}/messages?order=desc&limit=100`);
    if (state.currentId !== id) return;
    const msgs = res.data
      .reverse()
      .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'system');
    if (!msgs.length) emptyEl.hidden = false;
    for (const m of msgs) addMessage(m.role, m.content, m.createdAt);
    await showPendingApprovals(id);
  } catch (err) {
    addMessage('error', err.message);
  }
}

async function showPendingApprovals(conversationId) {
  const res = await api('/approvals?status=pending&limit=20').catch(() => null);
  if (!res?.data.length) return;
  const runIds = [...new Set(res.data.map((a) => a.runId))];
  for (const runId of runIds) {
    const run = (await api(`/agent/runs/${runId}`).catch(() => null))?.data.run;
    if (run?.conversationId === conversationId && run.status === 'awaiting_approval') {
      await followRun(run);
    }
  }
}

// ── Running the agent ───────────────────────────────────────────────
function thinkingRow() {
  const row = el('div', 'thinking');
  row.append(el('span', 'logo', 'J'));
  const body = el('div');
  const label = el('div', 'thinking-label', 'Thinking');
  const dots = el('span', 'dots');
  dots.append(el('span'), el('span'), el('span'));
  label.append(dots);
  const steps = el('ul', 'steps');
  body.append(label, steps);
  row.append(body);
  messagesEl.append(row);
  scrollDown();
  return {
    row,
    update(run) {
      steps.replaceChildren(
        ...run.steps
          .filter((s) => s.purpose || s.tool)
          .map((s) => el('li', s.status === 'succeeded' ? 'done' : '', s.purpose ?? s.tool)),
      );
      scrollDown();
    },
    remove: () => row.remove(),
  };
}

function approvalCard(a, onDecided) {
  const card = el('div', 'approval');
  const title = el('div', 'title');
  title.append(el('span', 'badge', a.kind === 'approval' ? 'Approval needed' : 'Confirm'));
  title.append(el('span', '', a.actionSummary || a.toolName));
  card.append(title);
  if (a.tainted) {
    card.append(
      el(
        'div',
        'muted small',
        '⚠ This action was planned after reading external content. Check it carefully.',
      ),
    );
  }
  const details = el('details');
  details.append(el('summary', '', 'Details'));
  details.append(el('pre', '', `${a.toolName}\n${JSON.stringify(a.args, null, 2)}`));
  card.append(details);
  const actions = el('div', 'actions');
  const approve = el('button', 'approve', 'Approve');
  const reject = el('button', 'reject', 'Reject');
  actions.append(approve, reject);
  card.append(actions);

  const decide = async (path) => {
    approve.disabled = reject.disabled = true;
    try {
      const res = await api(`/approvals/${a.id}/${path}`, { method: 'POST', body: {} });
      card.classList.add('decided');
      actions.replaceChildren(
        el('span', 'muted small', path === 'approve' ? 'Approved' : 'Rejected'),
      );
      onDecided(res.data.run);
    } catch (err) {
      approve.disabled = reject.disabled = false;
      toast(err.message);
    }
  };
  approve.addEventListener('click', () => decide('approve'));
  reject.addEventListener('click', () => decide('reject'));
  return card;
}

/** Polls a run until it finishes or needs approval, rendering progress and the outcome. */
async function followRun(run) {
  setBusy(true);
  const thinking = thinkingRow();
  try {
    let delay = 700;
    while (WAITING.has(run.status)) {
      thinking.update(run);
      await sleep(delay);
      delay = Math.min(delay * 1.3, 2500);
      run = (await api(`/agent/runs/${run.id}`)).data.run;
    }
    thinking.remove();

    if (run.status === 'awaiting_approval') {
      if (run.message) addMessage('assistant', run.message);
      await new Promise((resolve) => {
        let pending = run.pendingApprovals.length;
        for (const a of run.pendingApprovals) {
          const card = approvalCard(a, (next) => {
            run = next;
            if (--pending === 0) resolve();
          });
          messagesEl.append(card);
        }
        scrollDown();
        setBusy(false, true);
      });
      return followRun(run);
    }

    if (run.message) addMessage('assistant', run.message);
    else if (run.error) addMessage('error', run.error.message);
    else if (run.status !== 'completed')
      addMessage('error', `Run ${run.status.replace('_', ' ')}.`);
    return run;
  } catch (err) {
    thinking.remove();
    addMessage('error', err.message);
    return run;
  } finally {
    setBusy(false);
  }
}

/** Reads Server-Sent Events from a fetch response body: calls onEvent(name, data). */
async function readSse(res, onEvent) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep;
    while ((sep = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      let name = 'message';
      const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length) onEvent(name, JSON.parse(data.join('\n')));
    }
  }
}

/** An assistant bubble whose text grows as deltas arrive (rendered at most once a frame). */
function streamingBubble() {
  let row = null;
  let text = '';
  let scheduled = false;
  const render = () => {
    scheduled = false;
    if (!row) return;
    renderInto(row.querySelector('.bubble'), text);
    row.dataset.text = text;
    scrollDown();
  };
  return {
    get text() {
      return text;
    },
    append(delta) {
      if (!row) {
        row = addMessage('assistant', '');
        row.classList.add('streaming');
      }
      text += delta;
      if (!scheduled) {
        scheduled = true;
        requestAnimationFrame(render);
      }
    },
    /** Replaces the streamed text with the authoritative final reply. */
    finish(finalText) {
      text = finalText;
      if (!row) row = addMessage('assistant', '');
      row.classList.remove('streaming');
      render();
    },
    remove() {
      row?.remove();
      row = null;
      text = '';
    },
  };
}

async function send(text) {
  text = text.trim();
  if (!text || state.busy) return;
  addMessage('user', text);
  input.value = '';
  autosize();
  setBusy(true);

  const thinking = thinkingRow();
  const bubble = streamingBubble();
  const steps = new Map();
  let run = null;
  let finalRun = null;
  let streamError = null;

  try {
    const body = { message: text };
    if (state.currentId) body.conversationId = state.currentId;
    const res = await fetch('/api/agent/run/stream', {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.headers.get('content-type')?.includes('text/event-stream')) {
      const json = await res.json().catch(() => ({}));
      if (res.status === 401) showAuth();
      throw new Error(json.error?.message ?? `Request failed (${res.status})`);
    }

    await readSse(res, (event, data) => {
      if (event === 'run') {
        run = data.run;
        if (!state.currentId) {
          state.currentId = run.conversationId;
          history.replaceState(null, '', `#${run.conversationId}`);
          void loadConversations();
        }
      } else if (event === 'step') {
        steps.set(data.key, data);
        thinking.update({ steps: [...steps.values()] });
      } else if (event === 'delta') {
        thinking.remove();
        bubble.append(data.text);
      } else if (event === 'reset') {
        bubble.remove();
      } else if (event === 'done') {
        finalRun = data.run;
      } else if (event === 'error') {
        streamError = data.message;
      }
    });
  } catch (err) {
    streamError ??= err.message;
  }
  thinking.remove();

  try {
    if (finalRun && finalRun.status !== 'awaiting_approval' && !WAITING.has(finalRun.status)) {
      // Finished: the stored reply is authoritative (it may differ from what streamed if
      // the server regenerated it).
      if (finalRun.message) bubble.finish(finalRun.message);
      else {
        bubble.remove();
        addMessage('error', finalRun.error?.message ?? `Run ${finalRun.status.replace('_', ' ')}.`);
      }
      setBusy(false);
    } else if (finalRun || run) {
      // Needs approval, still running after the inline budget, or the stream dropped:
      // continue by polling the run.
      bubble.remove();
      if (streamError && !finalRun) console.error('stream interrupted:', streamError);
      await followRun(finalRun ?? run);
    } else {
      bubble.remove();
      addMessage('error', streamError ?? 'No response');
      setBusy(false);
    }
  } finally {
    await loadConversations().catch(() => {});
    const c = state.conversations.find((x) => x.id === state.currentId);
    if (c) $('chat-title').textContent = titleOf(c);
  }
}

// ── Composer ────────────────────────────────────────────────────────
const input = $('input');
const sendBtn = $('send');

function setBusy(busy, awaitingApproval = false) {
  state.busy = busy;
  document.querySelector('.chat').classList.toggle('busy', busy);
  $('status-text').textContent = busy
    ? 'Working…'
    : awaitingApproval
      ? 'Waiting for your approval'
      : 'Online';
  input.disabled = busy || awaitingApproval;
  input.placeholder = awaitingApproval ? 'Approve or reject the action above…' : 'Message Jarvis…';
  sendBtn.disabled = busy || awaitingApproval || !input.value.trim();
  if (!busy && !awaitingApproval) input.focus();
}

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
  sendBtn.disabled = state.busy || !input.value.trim();
}

input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send(input.value);
  }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  send(input.value);
});
for (const chip of document.querySelectorAll('.chip')) {
  chip.addEventListener('click', () => send(chip.dataset.prompt ?? chip.textContent));
}

// ── Boot ────────────────────────────────────────────────────────────
(async () => {
  setAuthMode(false);
  try {
    const res = await api('/auth/me');
    await enterApp(res.data.user);
  } catch {
    showAuth();
  }
})();
