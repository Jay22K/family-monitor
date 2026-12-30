'use strict';
const root = document.getElementById('root');
const DAY = 86400000;

// Builds elements. Text always goes in as text, never as HTML.
function h(tag, props, ...kids) {
  const [name, ...cls] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (cls.length) el.className = cls.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false));
  return el;
}
let toastTimer;
function toast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 4000);
}
async function api(method, url, body) {
  let r;
  try {
    r = await fetch(url, {
      method, credentials: 'same-origin',
      headers: { 'X-Requested-With': 'dashboard', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw new Error('Cannot reach the server. Check your connection.'); }
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && signedIn) { signedIn = false; start(); }
  if (!r.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}
const act = (fn) => async (e) => {
  const b = e?.currentTarget; if (b) b.disabled = true;
  try { await fn(e); } catch (err) { toast(err.message); } finally { if (b) b.disabled = false; }
};

const clock = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const dayName = (t) => new Date(t).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const midnight = (t) => new Date(t).setHours(0, 0, 0, 0);
// A phone's initials and a stable colour, so each child's phone has a recognisable face.
const initials = (d) => ((d.name || d.model || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('') || '?').toUpperCase();
const hueOf = (d) => String(((d.id - 1) % 6 + 6) % 6);
const addDays = (t, n) => { const d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); };
const isoDay = (t) => { const d = new Date(t); return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'); };
function ago(t) {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : dayName(t);
}
function duration(ms) {
  const m = Math.round(ms / 60000);
  return ms <= 0 ? '0 min' : m < 1 ? 'under 1 min' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

let signedIn = false, events = null, status = null, view = 'notifications', refresh = () => {}, onStatus = () => {}, leave = () => {};
let day = midnight(Date.now()), allDays = false;
// Multiple phones can be paired. `devices` is the full list; `deviceId` is the one being viewed.
let devices = [], deviceId = null, retentionDays = 90;
// Multi-user: the signed-in user's info (username, role).
let currentUser = null;
const withDev = (url) => (deviceId ? url + (url.includes('?') ? '&' : '?') + 'device=' + deviceId : url);

// ---------- sign in ----------
async function start() {
  if (events) { events.close(); events = null; }
  leave(); leave = () => {};
  try {
    const me = await api('GET', '/api/me');
    if (me.signedIn) { signedIn = true; currentUser = { id: me.id, username: me.username, role: me.role }; return openDashboard(); }
    gate(me.needsSetup);
  } catch (e) {
    root.replaceChildren(h('.gate', null, h('p', null, e.message), h('button', { onclick: start }, 'Try again')));
  }
}
function field(label, props) { return h('label.field', null, label, h('input', { required: true, ...props })); }
function gate(setup) {
  const error = h('p.error', { role: 'alert' });
  const form = h('form', {
    async onsubmit(e) {
      e.preventDefault(); error.textContent = '';
      const btn = form.querySelector('button'); btn.disabled = true;
      try {
        await api('POST', setup ? '/api/setup' : '/api/login', Object.fromEntries(new FormData(form)));
        await start();
      } catch (err) { error.textContent = err.message; btn.disabled = false; }
    },
  },
    setup && field('Setup code', { name: 'code', autocomplete: 'off', placeholder: 'Printed when you set up the server' }),
    field('User name', { name: 'username', autocomplete: 'username' }),
    field('Password', { name: 'password', type: 'password', autocomplete: setup ? 'new-password' : 'current-password', minLength: setup ? 10 : 0 }),
    error, h('button.main', { type: 'submit' }, setup ? 'Create admin account' : 'Sign in'));
  root.replaceChildren(h('main.gate', null, h('.card', null,
    h('img', { src: '/icon.svg', alt: '' }),
    h('h1', null, setup ? 'Create the admin account' : 'Family Monitor'),
    setup && h('p.soft.small', null, 'Use at least 10 characters. This is the admin account. You can add more users later.'), form),
    h('p.small.download', null, 'On your child’s phone? ', h('a', { href: '/app' }, 'Install the Android app'))));
}

// ---------- shell ----------
const BASE_VIEWS = { notifications: 'Notifications', chats: 'Chats', sms: 'SMS', calls: 'Calls', messaging: 'Messaging', apps: 'All apps', screen: 'Screen', listen: 'Listen', location: 'Location', phone: 'Phone setup' };
function getViews() { return currentUser && currentUser.role === 'admin' ? { ...BASE_VIEWS, users: 'Users' } : BASE_VIEWS; }
function openDashboard() {
  const VIEWS = getViews();
  const head = h('.who'), warn = h('div'), body = h('main');
  const nav = h('nav', { 'aria-label': 'Sections' }, Object.entries(VIEWS).map(([id, name]) => h('button', { onclick: () => go(id), 'data-id': id }, name)));
  const go = (id) => {
    leave(); leave = () => {}; view = id; refresh = () => {}; onStatus = () => {};
    for (const b of nav.children) b.toggleAttribute('aria-current', false), b.dataset.id === id && b.setAttribute('aria-current', 'page');
    body.replaceChildren();
    ({ notifications: notificationsView, chats: chatsView, sms: () => logView(body, SMS), calls: () => logView(body, CALLS), messaging: () => activityView(body, true), apps: () => activityView(body, false), screen: screenView, listen: listenView, location: locationView, phone: phoneView, users: usersView })[id](body);
  };
  root.replaceChildren(h('.wrap', null,
    h('header.hero', null, head,
      h('.userinfo', null,
        currentUser ? h('span.username', null, currentUser.username) : null,
        currentUser && currentUser.role === 'admin' ? h('span.badge.admin', null, 'Admin') : null,
        h('button.link.signout', { onclick: act(async () => { await api('POST', '/api/logout'); signedIn = false; currentUser = null; start(); }) }, 'Sign out'))),
    nav, warn, body));

  const dev = () => devices.find((d) => d.id === deviceId) || null;
  function batteryChip(p) {
    if (!Number.isInteger(p.battery)) return null;
    const low = p.battery <= 15 && !p.charging;
    return h('.chip.batt' + (p.charging ? '.charging' : '') + (low ? '.low' : ''), { title: p.charging ? 'Charging' : 'Battery level' },
      h('.battmeter', null, h('i', { style: `width:${Math.max(7, p.battery)}%` })),
      h('span', null, p.battery + '%' + (p.charging ? ' charging' : '')));
  }
  function showHeader() {
    const d = dev();
    const picker = devices.length > 1
      ? h('select.phonepick', { 'aria-label': 'Which phone to view', onchange: (e) => selectDevice(Number(e.target.value)) },
        devices.map((x) => h('option', { value: x.id, selected: x.id === deviceId }, x.name || x.model)))
      : h('h1', null, d ? (d.name || d.model) : 'Family Monitor');
    const live = d && d.screen.watching && d.screen.ready;
    const avatar = d
      ? h('.avatar', { 'data-hue': hueOf(d) }, initials(d))
      : h('.avatar.none', null, h('img', { src: '/icon.svg', alt: '' }));
    head.replaceChildren(avatar,
      h('.info', null, picker,
        d && d.number ? h('.phonenum.small.soft', null, d.number) : null,
        h('.chips', null,
          h('.chip.status' + (live ? '.live' : d && d.online ? '.on' : '.off'), null,
            h('span.dot' + (live ? '.live' : d && d.online ? '.on' : '')),
            !d ? 'No phone connected yet' : live ? 'Screen sharing is on' : d.online ? 'Online' : 'Offline · last seen ' + ago(d.lastSeen)),
          d ? batteryChip(d.phone) : null)));
    drawWarn();
  }
  function drawWarn() {
    const d = dev(), p = d ? d.phone : {};
    const missing = d && 'notificationAccess' in p ? [
      !p.notificationAccess && 'Notification access is off, so no notifications are recorded.',
      !p.usageAccess && 'Usage access is off, so app activity is not recorded.',
      p.smsAccess === false && 'SMS access is off, so SMS messages are not recorded.',
      p.callAccess === false && 'Call log access is off, so calls are not recorded.',
      !p.showNotices && !p.silentReady && 'Notifications are off, so one-tap screen requests cannot appear. Use silent screen mode, or allow notifications, to use screen viewing.',
      !p.batteryUnrestricted && 'Battery use is restricted, so the phone may drop offline.'].filter(Boolean) : [];
    warn.replaceChildren(...(missing.length ? [h('.warn', null, h('b', null, 'Fix these in the app on ' + (d.name || d.model)), h('ul', null, missing.map((m) => h('li', null, m))))] : []));
  }
  function selectDevice(id) {
    if (id === deviceId) return;
    deviceId = id; status = dev(); showHeader(); go(view);
  }

  let first = true, lastCount = 0;
  function applyDevices(payload) {
    devices = payload.devices || []; retentionDays = payload.retentionDays || retentionDays;
    if (devices.length && (!deviceId || !devices.find((d) => d.id === deviceId))) deviceId = devices[0].id;
    if (!devices.length) deviceId = null;
    const grew = devices.length > lastCount; lastCount = devices.length;
    status = dev(); showHeader();
    if (first) { first = false; go(deviceId ? view : 'phone'); }
    else if (!deviceId && view !== 'phone') go('phone');
    else { if (grew && view === 'phone') toast('Phone connected'); onStatus(status); }
  }
  function applyStatus(s) {
    const i = devices.findIndex((d) => d.id === s.id);
    if (i < 0) devices.push(s); else devices[i] = s;
    if (!deviceId) { deviceId = s.id; status = s; showHeader(); if (first) { first = false; go(view); } return; }
    if (s.id === deviceId) { status = s; showHeader(); onStatus(status); }
    else if (devices.length > 1) showHeader();   // keep the picker's other entries fresh
  }

  events = new EventSource('/api/events');
  events.addEventListener('devices', (e) => applyDevices(JSON.parse(e.data)));
  events.addEventListener('status', (e) => applyStatus(JSON.parse(e.data)));
  events.addEventListener('notifications', (e) => { const d = JSON.parse(e.data); if (d.deviceId === deviceId) refresh('notifications', d.items); });
  for (const name of ['usage', 'sms', 'calls', 'location', 'screenshot']) events.addEventListener(name, (e) => { const d = JSON.parse(e.data || '{}'); if (!d.deviceId || d.deviceId === deviceId) refresh(name); });
  events.onerror = () => {
    head.querySelector('.chip.status')?.replaceChildren(h('span.dot'), 'Reconnecting to the server…');
    if (events?.readyState === EventSource.CLOSED) start();
  };
}

// Shared day picker
function dayPicker(change, withAll) {
  const input = h('input', { type: 'date', 'aria-label': 'Date', onchange: () => { if (input.value) { const [y, m, d] = input.value.split('-'); set(new Date(y, m - 1, d).getTime()); } } });
  const next = h('button', { 'aria-label': 'Next day', onclick: () => set(addDays(day, 1)) }, '›');
  const all = withAll && h('input', { type: 'checkbox', checked: allDays, onchange: () => { allDays = all.checked; draw(); change(); } });
  const box = h('.day', null, h('button', { 'aria-label': 'Previous day', onclick: () => set(addDays(day, -1)) }, '‹'), input, next);
  function set(t) { day = Math.min(midnight(t), midnight(Date.now())); if (all) { allDays = all.checked = false; } draw(); change(); }
  function draw() {
    input.value = isoDay(day); input.max = isoDay(Date.now());
    next.disabled = day >= midnight(Date.now()); box.classList.toggle('off', !!all && allDays);
  }
  draw();
  return [box, all && h('label.toggle', null, all, 'All dates')].filter(Boolean);
}
const debounce = (fn, ms) => { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; };

// ---------- notifications ----------
function notificationsView(body) {
  const search = h('input.grow', { type: 'search', placeholder: 'Search sender, text or app', 'aria-label': 'Search notifications', oninput: debounce(() => load(), 250) });
  const app = h('select', { 'aria-label': 'App', onchange: () => load() }, h('option', { value: '' }, 'All apps'));
  const list = h('.card.list'), more = h('button.more', { hidden: true, onclick: act(() => load(true)) }, 'Show older');
  let next = null, run = 0, lastDay = null;
  body.append(h('.bar', null, search, app, dayPicker(() => load(), true)), list, more);

  api('GET', withDev('/api/apps')).then((r) => app.append(...r.apps.map((a) => h('option', { value: a.pkg }, a.app)))).catch(() => {});

  async function load(older) {
    const mine = ++run;
    const p = new URLSearchParams({ q: search.value, pkg: app.value });
    if (!allDays) { p.set('from', day); p.set('to', addDays(day, 1)); }
    if (older && next) p.set('before', next);
    try {
      const r = await api('GET', withDev('/api/notifications?' + p));
      if (mine !== run) return;
      if (!older) { list.replaceChildren(); lastDay = null; }
      for (const n of r.items) {
        const d = midnight(n.time);
        if (allDays && d !== lastDay) list.append(h('.dayhead', null, dayName(d)));
        lastDay = d;
        list.append(h('article.note', null, h('time', { dateTime: new Date(n.time).toISOString() }, clock(n.time)),
          h('div', null, h('.app', null, n.app, n.messaging ? h('span.tag', null, 'Messaging') : null),
            n.title && h('.title', null, n.title),
            n.text ? h('.text', null, n.text) : !n.title && h('.text.soft', null, 'No content was shown'))));
      }
      if (!list.children.length) list.append(h('.empty', null, search.value || app.value ? 'No notifications match.' : allDays ? 'No notifications recorded yet.' : 'No notifications on this day.'));
      next = r.next; more.hidden = !next;
    } catch (e) { if (mine === run) toast(e.message); }
  }
  load();
  const live = debounce(() => { if (window.scrollY < 300) load(); else toast('New notifications arrived. Scroll up to see them.'); }, 400);
  refresh = (what) => { if (what === 'notifications' && (allDays || day === midnight(Date.now()))) live(); };
}

// ---------- SMS and calls ----------
const person = (r) => [h('.title', null, r.name || r.number || 'Private number'), r.name && r.number && h('.app', null, r.number)];
const talkTime = (s) => (s < 60 ? `${s} sec` : `${Math.floor(s / 60)} min ${s % 60} sec`);
const CALL_NAMES = { incoming: 'Incoming', outgoing: 'Outgoing', missed: 'Missed', rejected: 'Declined', blocked: 'Blocked' };
const SMS = {
  id: 'sms', hint: 'Search name, number or text', none: 'No SMS',
  note: 'One-time codes are hidden on the phone before anything is sent here. Picture messages and RCS chats are not in the phone’s SMS list, so they do not appear.',
  row: (r) => [person(r), h('.text', null, r.sent ? h('span.tag.first', null, 'Sent') : null, r.text || 'No text')],
};
const CALLS = {
  id: 'calls', hint: 'Search name or number', none: 'No calls',
  note: 'Phone calls only. WhatsApp calls show under Notifications when they ring. Calls are never recorded or listened to.',
  row: (r) => [person(r), h('.text', null, h('span.tag.first' + (r.kind === 'missed' ? '.missed' : ''), null, CALL_NAMES[r.kind]), r.seconds > 0 ? talkTime(r.seconds) : 'Not answered')],
};
function logView(body, kind) {
  const search = h('input.grow', { type: 'search', placeholder: kind.hint, 'aria-label': kind.hint, oninput: debounce(() => load(), 250) });
  const list = h('.card.list'), more = h('button.more', { hidden: true, onclick: act(() => load(true)) }, 'Show older');
  let next = null, run = 0, lastDay = null;
  body.append(h('.bar', null, search, dayPicker(() => load(), true)), list, more, h('p.soft.small.chatnote', null, kind.note));
  async function load(older) {
    const mine = ++run, p = new URLSearchParams({ q: search.value });
    if (!allDays) { p.set('from', day); p.set('to', addDays(day, 1)); }
    if (older && next) p.set('before', next);
    try {
      const r = await api('GET', withDev(`/api/${kind.id}?` + p));
      if (mine !== run) return;
      if (!older) { list.replaceChildren(); lastDay = null; }
      for (const x of r.items) {
        const d = midnight(x.time);
        if (allDays && d !== lastDay) list.append(h('.dayhead', null, dayName(d)));
        lastDay = d;
        list.append(h('article.note', null, h('time', { dateTime: new Date(x.time).toISOString() }, clock(x.time)), h('div', null, kind.row(x).flat())));
      }
      if (!list.children.length) list.append(h('.empty', null, kind.none + (search.value ? ' match.' : allDays ? ' recorded yet.' : ' on this day.')));
      next = r.next; more.hidden = !next;
    } catch (e) { if (mine === run) toast(e.message); }
  }
  load();
  const live = debounce(() => { if (window.scrollY < 300) load(); }, 400);
  refresh = (what) => { if (what === kind.id && (allDays || day === midnight(Date.now()))) live(); };
}

// ---------- chats ----------
function chatsView(body) {
  const list = h('.card.list.chatlist'), thread = h('.card.thread'), wrap = h('.chats', null, list, thread);
  let open = null, run = 0;
  body.append(wrap, h('p.soft.small.chatnote', null, 'This shows WhatsApp messages from notifications, and \u2014 if you turned on \u201cRead WhatsApp chats on screen\u201d in the app \u2014 the messages shown on his screen, both his and the other person\u2019s. What never appears on his screen, and photos or voice notes, are not included.'));
  const same = (a, b) => a && b && a.pkg === b.pkg && a.chat === b.chat;
  const when = (t) => (midnight(t) === midnight(Date.now()) ? clock(t) : new Date(t).toLocaleDateString([], { day: 'numeric', month: 'short' }));

  async function loadList() {
    const { chats } = await api('GET', withDev('/api/chats'));
    list.replaceChildren(...chats.map((c) => h('button.chat', { 'data-key': c.pkg + ' ' + c.chat, 'aria-current': same(c, open) ? 'true' : null, onclick: act(() => show(c)) },
      h('span.name', null, c.chat), h('time.small.soft', null, when(c.time)),
      h('span.last.small.soft', null, (c.title !== c.chat ? c.title.slice(c.chat.length + 2) + ': ' : '') + (c.text || 'No text shown')),
      h('span.tag', null, c.app))));
    if (!chats.length) list.append(h('.empty', null, 'No messages yet. They appear here as they arrive on the phone.'));
    return chats;
  }
  async function show(c, before) {
    const mine = ++run;
    const r = await api('GET', withDev('/api/chat?' + new URLSearchParams({ pkg: c.pkg, chat: c.chat, ...(before ? { before } : {}) })));
    if (mine !== run) return;
    const fresh = !same(c, open);
    open = c; wrap.classList.add('open');
    for (const b of list.children) b.toggleAttribute('aria-current', b.dataset.key === c.pkg + ' ' + c.chat);
    let last = null;
    const bubbles = r.items.flatMap((m) => {
      const d = midnight(m.time), head = d !== last ? h('.daymark.small.soft', null, dayName(d)) : null; last = d;
      const who = m.title !== c.chat ? m.title.slice(c.chat.length + 2) : '';
      return [head, h('.bubble', null, who && h('b.small', null, who), h('.text', null, m.text || 'No text shown'), h('time.small.soft', null, clock(m.time)))].filter(Boolean);
    });
    const older = r.older && h('button.link.older', { onclick: act(() => show(c, r.older)) }, 'Show older messages');
    if (before) {
      const box = thread.querySelector('.messages'), h0 = box.scrollHeight;
      box.querySelector('.older')?.remove(); box.prepend(...[older, ...bubbles].filter(Boolean)); box.scrollTop += box.scrollHeight - h0;
      return;
    }
    const old = thread.querySelector('.messages'), atEnd = fresh || !old || old.scrollHeight - old.scrollTop - old.clientHeight < 80;
    if (!fresh && !atEnd) return toast('New messages arrived in this chat.');
    const box = h('.messages', { tabIndex: 0 }, older, bubbles);
    thread.replaceChildren(h('.threadhead', null, h('button.link.back', { onclick: () => { open = null; wrap.classList.remove('open'); thread.replaceChildren(hint()); loadList().catch(() => {}); } }, '‹ Chats'), h('b', null, c.chat), h('span.small.soft', null, c.app)), box);
    box.scrollTop = box.scrollHeight;
  }
  const hint = () => h('.empty', null, 'Choose a chat to read its messages.');
  thread.append(hint());
  const load = async () => { try { await loadList(); if (open) { await show(open); await loadList(); } } catch (e) { toast(e.message); } };
  load();
  const live = debounce(load, 400);
  refresh = (what, items) => { if (what === 'notifications' && items.some((n) => n.messaging)) live(); };
}

// ---------- activity ----------
const NS = 'http://www.w3.org/2000/svg';
function strip(a, from, to) {
  const s = document.createElementNS(NS, 'svg');
  s.setAttribute('viewBox', '0 0 1440 34'); s.setAttribute('preserveAspectRatio', 'none'); s.setAttribute('class', 'strip'); s.setAttribute('role', 'img');
  s.setAttribute('aria-label', `${a.app}: used ${duration(a.ms)}, ${a.notes.length} notifications`);
  const rect = (cls, x, y, w, hh) => { const r = document.createElementNS(NS, 'rect'); for (const [k, v] of Object.entries({ class: cls, x, y, width: w, height: hh })) r.setAttribute(k, v); s.append(r); };
  const x = (t) => (t - from) / (to - from) * 1440;
  rect('track', 0, 10, 1440, 24);
  for (const [b, e] of a.sessions) rect('use', x(b), 10, Math.max(3, x(e) - x(b)), 24);
  for (const t of a.notes) rect('bell', Math.min(1437, x(t)), 0, 3, 7);
  return s;
}
function activityView(body, messagingOnly) {
  const summary = h('p.soft', { style: '' }), list = h('.card.list');
  const open = new Set();
  let run = 0;
  body.append(h('.bar', null, dayPicker(() => load()), summary),
    h('.key', null, h('span', null, h('i'), 'App on screen'), h('span', null, h('i.bell'), 'Notification arrived')), list,
    messagingOnly && h('p.soft.small', { }, h('br'), 'Message text comes only from notifications. Chats inside WhatsApp and other apps stay private and are never opened.'));
  async function load() {
    const mine = ++run, from = day, to = addDays(day, 1);
    try {
      let { apps } = await api('GET', withDev(`/api/activity?from=${from}&to=${to}`));
      if (mine !== run) return;
      if (messagingOnly) apps = apps.filter((a) => a.messaging);
      const total = apps.reduce((n, a) => n + a.ms, 0), notes = apps.reduce((n, a) => n + a.notes.length, 0);
      summary.textContent = apps.length ? `${duration(total)} in total, ${notes} ${notes === 1 ? 'notification' : 'notifications'}` : '';
      const previews = messagingOnly ? (await api('GET', withDev(`/api/notifications?messaging=1&from=${from}&to=${to}`))).items : [];
      if (mine !== run) return;
      list.replaceChildren(...apps.map((a) => {
        const mineNotes = previews.filter((n) => n.pkg === a.pkg).slice(0, 5);
        return h('.app-row', null,
          h('.app-top', null, h('b', null, a.app), h('span', null, duration(a.ms)),
            h('span.soft.small', null, `opened ${a.sessions.length}×, ${a.notes.length} ${a.notes.length === 1 ? 'notification' : 'notifications'}`)),
          strip(a, from, to), h('.hours', { 'aria-hidden': 'true' }, ['12 am', '6 am', '12 pm', '6 pm', '12 am'].map((t) => h('span', null, t))),
          (a.sessions.length || mineNotes.length) ? h('details', { open: open.has(a.pkg), ontoggle: (e) => (e.target.open ? open.add(a.pkg) : open.delete(a.pkg)) },
            h('summary', null, messagingOnly ? 'Times and latest previews' : 'Times'),
            h('ul', null, a.sessions.map(([b, e]) => h('li', null, `${clock(b)} to ${clock(e)} (${duration(e - b)})`))),
            mineNotes.map((n) => h('p.small', null, h('span.soft', null, clock(n.time) + '  '), h('b', null, n.title), n.title && n.text ? ': ' : '', n.text))) : null);
      }));
      if (!apps.length) list.append(h('.empty', null, messagingOnly ? 'No messaging activity on this day.' : 'No app activity on this day.'));
    } catch (e) { if (mine === run) toast(e.message); }
  }
  load();
  const live = debounce(load, 800);
  refresh = (what) => { if ((what === 'usage' || what === 'notifications') && day === midnight(Date.now())) live(); };
}

// ---------- location ----------
function locationView(body) {
  const info = h('p.soft'), mapEl = h('.map'), list = h('.card.list');
  const btn = h('button.main', { onclick: act(async () => { await api('POST', withDev('/api/locate')); toast('Asking the phone for its location now\u2026'); }) }, 'Locate now');
  body.append(h('.bar', null, btn, dayPicker(() => load(), true), info), mapEl, list,
    h('p.soft.small', { style: 'margin-top:12px' }, 'Needs location turned on in the app, set to \u201cAllow all the time.\u201d Indoors a fix can be off by some distance, or unavailable.'));
  let map = null, layer = null, run = 0;
  function ensureMap() {
    if (!map) {
      map = L.map(mapEl, { attributionControl: true });
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Tiles \u00a9 Esri' }).addTo(map);
      layer = L.layerGroup().addTo(map);
      map.setView([20, 0], 2);
      setTimeout(() => map && map.invalidateSize(), 120);
    }
    return map;
  }
  async function load() {
    const mine = ++run, p = new URLSearchParams();
    if (!allDays) { p.set('from', day); p.set('to', addDays(day, 1)); }
    try {
      const { items } = await api('GET', withDev('/api/locations?' + p));
      if (mine !== run) return;
      ensureMap(); layer.clearLayers();
      if (!items.length) {
        info.textContent = allDays ? 'No location recorded yet.' : 'No location on this day.';
        list.replaceChildren(h('.empty', null, 'Nothing here. Tap Locate now when the phone is online.'));
        return;
      }
      const latest = items[0];
      info.textContent = `Last seen ${ago(latest.time)}${latest.accuracy ? `, within about ${Math.round(latest.accuracy)} m` : ''}.`;
      const pts = items.map((x) => [x.lat, x.lng]);
      if (items.length > 1) L.polyline(pts, { color: '#1f4b7a', weight: 2, opacity: .5 }).addTo(layer);
      for (let i = items.length - 1; i >= 0; i--) {
        const x = items[i], newest = i === 0;
        if (newest && x.accuracy) L.circle([x.lat, x.lng], { radius: x.accuracy, color: '#c65d14', weight: 1, fillOpacity: .12 }).addTo(layer);
        // Direction cone for the newest point when bearing is available
        if (newest && x.bearing != null) {
          const deg = x.bearing, r = 40; // cone visual radius in pixels
          const coneIcon = L.divIcon({
            className: 'dir-cone',
            html: `<svg width="80" height="80" viewBox="0 0 80 80" style="transform:rotate(${deg}deg)">
              <path d="M40 8 L52 40 L40 36 L28 40 Z" fill="rgba(14,118,106,0.45)" stroke="rgba(14,118,106,0.8)" stroke-width="1.5"/>
            </svg>`,
            iconSize: [80, 80],
            iconAnchor: [40, 40]
          });
          L.marker([x.lat, x.lng], { icon: coneIcon, interactive: false, zIndexOffset: -1 }).addTo(layer);
        }
        L.circleMarker([x.lat, x.lng], { radius: newest ? 8 : 4, color: newest ? '#c65d14' : '#1f4b7a', fillColor: newest ? '#e07a2f' : '#1f4b7a', fillOpacity: newest ? 1 : .6, weight: 2 })
          .addTo(layer).bindPopup(`${new Date(x.time).toLocaleString()}${x.accuracy ? `<br>within ~${Math.round(x.accuracy)} m` : ''}${x.bearing != null ? `<br>heading ${x.bearing}\u00b0` : ''}`);
      }
      map.fitBounds(L.latLngBounds(pts).pad(0.3), { maxZoom: 17 });
      list.replaceChildren(...items.map((x) => h('.place', null,
        h('time', null, clock(x.time)),
        h('div', null, h('div', null, `${x.lat.toFixed(5)}, ${x.lng.toFixed(5)}`),
          h('a.small', { href: `https://www.openstreetmap.org/?mlat=${x.lat}&mlon=${x.lng}#map=17/${x.lat}/${x.lng}`, target: '_blank', rel: 'noopener' }, 'Open in map'),
          x.accuracy ? h('span.soft.small', null, `  \u00b7 within ~${Math.round(x.accuracy)} m`) : null))));
    } catch (e) { if (mine === run) toast(e.message); }
  }
  leave = () => { if (map) { map.remove(); map = null; } };
  load();
  const live = debounce(load, 600);
  refresh = (what) => { if (what === 'location' && (allDays || day === midnight(Date.now()))) live(); };
}

// ---------- screen ----------
const ENDINGS = {
  declined: 'Your child did not tap Allow on the phone.',
  stopped: 'Screen viewing was turned off on the phone.',
  disabled: 'You turned screen viewing off.',
};
function screenView(body) {
  const phone = h('.phone'), text = h('p'), buttons = h('.bar'), shots = h('.shots');
  let img = null, streaming = false, stopped = false, url = null, ctl = null, note = null;
  body.append(h('.screen', null, phone, h('.side', null,
    h('.card.stack', null, h('h2', null, 'Live screen'), text, buttons, (note = h('p.soft.small'))),
    h('.card', null, h('h2', null, 'Saved screenshots'), shots))));

  // Pulls live pictures while the parent is viewing. The phone keeps the permission the whole time.
  async function watch() {
    if (streaming) return; streaming = true;
    let after = 0;
    try { await api('POST', withDev('/api/screen/watch')); } catch (e) { toast(e.message); }
    while (!stopped && status.screen.watching && status.screen.ready) {
      try {
        ctl = new AbortController();
        const r = await fetch(withDev('/api/screen/frame?after=' + after), { signal: ctl.signal });
        if (r.status === 200) {
          after = r.headers.get('X-Frame-Seq');
          const nu = URL.createObjectURL(await r.blob());
          if (!img) { img = h('img', { alt: 'Live view of the phone screen' }); phone.replaceChildren(img); }
          img.src = nu; await img.decode().catch(() => {});
          if (url) URL.revokeObjectURL(url); url = nu;
        } else if (r.status !== 204) await new Promise((k) => setTimeout(k, 1000));
      } catch { if (!stopped) await new Promise((k) => setTimeout(k, 1500)); }
    }
    streaming = false; img = null; if (url) URL.revokeObjectURL(url); url = null;
  }
  const stopWatch = () => act(async () => { ctl?.abort(); await api('POST', withDev('/api/screen/unwatch')); })();
  const call = (what, msg) => act(async () => { await api('POST', withDev('/api/screen/' + what)); if (msg) toast(msg); });

  function draw(s) {
    const sc = s.screen, usable = sc.desired === 'on' && sc.ready;
    phone.classList.toggle('live', sc.watching && usable);
    note.textContent = usable
      ? (sc.silent
        ? 'Silent mode is on: you can view or take a screenshot any time the phone is unlocked, with no tap on the phone. Viewing pauses while the phone is locked. Apps that block capture, such as banking apps, appear black.'
        : 'Your child tapped Allow once. You can view or take a screenshot any time, with no more asking, until the phone restarts. A notice stays on the phone the whole time. Apps that block capture, such as banking apps, appear black.')
      : (sc.silent
        ? 'Silent mode is set up, so no tap is needed on the phone.'
        : 'The first time, and again after the phone restarts, your child taps Allow once on the phone. After that you will not need to ask again.');

    if (sc.desired !== 'on') {
      if (img) { ctl?.abort(); img = null; }
      phone.replaceChildren(h('p', null, 'Screen viewing is off'));
      text.textContent = !s.online ? 'The phone is offline. You can still turn this on; it will ask as soon as the phone is back.' : ENDINGS[sc.reason] || 'Turn this on to see the phone\u2019s screen whenever you want.';
      buttons.replaceChildren(h('button.main', { onclick: call('enable') }, 'Turn on screen viewing'));
      return;
    }
    if (!sc.ready) {
      if (img) { ctl?.abort(); img = null; }
      phone.replaceChildren(h('p', null, !s.online ? 'Waiting for the phone to come online\u2026' : sc.silent ? 'Setting up\u2026 no tap needed.' : 'Waiting for your child to tap Allow on the phone\u2026'));
      text.textContent = !s.online ? 'It will start as soon as the phone is back online.' : sc.silent ? 'Starting silent screen viewing on the phone.' : 'A notice is on the phone asking for one tap to allow screen viewing.';
      buttons.replaceChildren(h('button.danger', { onclick: call('disable') }, 'Cancel'));
      return;
    }
    // Ready: the permission is held on the phone, so no more asking.
    buttons.replaceChildren(
      h('button.main', { onclick: call('shot'), disabled: sc.shotPending }, sc.shotPending ? 'Taking screenshot\u2026' : 'Take screenshot'),
      sc.watching ? h('button', { onclick: () => stopWatch() }, 'Stop viewing') : h('button', { onclick: call('watch') }, 'View live'),
      h('button.danger', { onclick: call('disable') }, 'Turn off'),
    );
    if (sc.watching) {
      text.textContent = 'Viewing live.';
      if (!img) phone.replaceChildren(h('p', null, 'Waiting for the first picture\u2026'));
      watch();
    } else {
      if (img) { ctl?.abort(); img = null; }
      phone.replaceChildren(h('p', null, 'Ready. Choose an option on the right.'));
      text.textContent = 'Screen viewing is ready. Turning off needs one Allow tap next time.';
    }
  }
  async function loadShots() {
    try {
      const { items } = await api('GET', withDev('/api/screenshots'));
      shots.replaceChildren(...items.map((s) => h('.shot', null,
        h('a', { href: '/api/screenshots/' + s.id, target: '_blank', rel: 'noopener' }, h('img', { src: '/api/screenshots/' + s.id, loading: 'lazy', alt: 'Screenshot from ' + new Date(s.time).toLocaleString() })),
        h('div', null, h('span.small.soft', null, new Date(s.time).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })),
          h('button.link.danger', { 'aria-label': 'Delete screenshot', onclick: act(async () => { if (confirm('Delete this screenshot?')) { await api('DELETE', '/api/screenshots/' + s.id); loadShots(); } }) }, 'Delete')))));
      if (!items.length) shots.replaceChildren(h('p.soft.small', null, 'None yet.'));
    } catch (e) { toast(e.message); }
  }
  leave = () => { stopped = true; ctl?.abort(); if (status && status.screen.watching) navigator.sendBeacon?.(withDev('/api/screen/unwatch')); };
  onStatus = draw; draw(status); loadShots();
  refresh = (what) => { if (what === 'screenshot') { loadShots(); toast('Screenshot saved'); } };
}

// ---------- listen ----------
function listenView(body) {
  let ctx = null, playing = false, stopped = false, seq = 0, nextTime = 0;
  const text = h('p'), warn = h('div'), buttons = h('.bar'), note = h('p.soft.small');
  body.append(h('.screen', null, h('.card.stack', null, h('h2', null, 'Listen'), text, warn, buttons, note)));
  const sleep = (ms) => new Promise((k) => setTimeout(k, ms));

  function ensureCtx() {
    if (!ctx || ctx.state === 'closed') { ctx = new (window.AudioContext || window.webkitAudioContext)(); nextTime = 0; }
    if (ctx.state === 'suspended') ctx.resume();
  }
  // Decode a 16 kHz mono PCM16 chunk and schedule it to play right after the previous one.
  function schedule(arrayBuffer) {
    if (!ctx || ctx.state === 'closed') return;
    const pcm = new Int16Array(arrayBuffer);
    if (!pcm.length) return;
    const ab = ctx.createBuffer(1, pcm.length, 16000), ch = ab.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource(); src.buffer = ab; src.connect(ctx.destination);
    const now = ctx.currentTime;
    if (nextTime < now + 0.08) nextTime = now + 0.08;   // (re)sync if we just started or fell behind
    src.start(nextTime); nextTime += ab.duration;
  }
  async function playLoop() {
    if (playing) return; playing = true; seq = 0; nextTime = 0;
    while (!stopped && status && status.listen.on) {
      try {
        const r = await fetch(withDev('/api/audio?after=' + seq));
        if (r.status === 200) { seq = r.headers.get('X-Audio-Seq'); schedule(await r.arrayBuffer()); }
        else if (r.status === 409) break;
        else if (r.status !== 204) await sleep(600);
      } catch { if (!stopped) await sleep(600); }
    }
    playing = false;
  }
  const tryPlay = () => { if (status && status.listen.on && ctx && ctx.state === 'running') playLoop(); };
  const turnOn = act(async () => { ensureCtx(); await api('POST', withDev('/api/listen/on')); });
  const turnOff = act(async () => { await api('POST', withDev('/api/listen/off')); });

  function draw(s) {
    if (!s) { text.textContent = 'No phone connected yet.'; buttons.replaceChildren(); warn.replaceChildren(); note.textContent = ''; return; }
    const on = s.listen.on, mic = s.phone.micAccess;
    warn.replaceChildren(...(on && mic === false
      ? [h('.warn', null, h('b', null, 'Microphone access is off on the phone'),
        h('p.small', null, 'Open the app on ' + (s.name || s.model) + ', go to Listening, and turn on Microphone. Until then there is nothing to hear.'))]
      : []));
    note.textContent = on
      ? 'While this is on, ' + (s.name || s.model) + ' shows a notice that you are listening, and your child can tap Stop. Nothing is recorded or saved.'
      : 'Turn this on to hear your child live — useful when making a call is hard for them. Their phone clearly shows that you are listening; it is never hidden.';
    if (!on) {
      stopped = true;
      text.textContent = !s.online ? 'The phone is offline right now. You can still start; it will connect when the phone is back.' : 'Listening is off.';
      buttons.replaceChildren(h('button.main', { onclick: turnOn }, 'Start listening'));
      return;
    }
    stopped = false;
    const running = ctx && ctx.state === 'running';
    text.textContent = !s.online ? 'Waiting for the phone to come online…' : running ? 'Listening… you should hear sound now.' : 'Listening is on.';
    buttons.replaceChildren(...[
      running ? null : h('button.main', { onclick: act(async () => { ensureCtx(); tryPlay(); draw(status); }) }, 'Tap to hear'),
      h('button.danger', { onclick: turnOff }, 'Stop listening'),
    ].filter(Boolean));
    tryPlay();
  }
  // Leaving the tab stops the microphone, so the phone's mic is never on with nobody listening.
  leave = () => { stopped = true; if (ctx) ctx.close().catch(() => {}); if (status && status.listen.on) navigator.sendBeacon?.(withDev('/api/listen/off')); };
  onStatus = draw; draw(status);
}

// ---------- phone setup ----------
function phoneView(body) {
  let shown = null, nameVal = '', numVal = '', editing = 0, eName = '', eNum = '';
  const box = h('.stack');
  body.append(box);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  // The phone cannot open "localhost"; show this computer's address on the home network instead.
  const address = () => (!local ? location.origin : shown ? shown.lan.join('  or  ') || 'this computer has no network address' : 'shown after you get a code');
  const getCode = act(async () => {
    shown = await api('POST', '/api/pair-code', { ...(nameVal.trim() ? { name: nameVal.trim() } : {}), ...(numVal.trim() ? { number: numVal.trim() } : {}) });
    draw();
  });
  const startEdit = (d) => { editing = d.id; eName = d.name || ''; eNum = d.number || ''; draw(); };
  const cancelEdit = () => { editing = 0; draw(); };
  const saveEdit = act(async () => {
    const name = eName.trim() || null, number = eNum.trim() || null;
    await api('POST', '/api/device/name', { id: editing, name: eName, number: eNum });
    const d = devices.find((x) => x.id === editing); if (d) { d.name = name; d.number = number; }
    editing = 0; toast('Saved'); draw();
  });

  // PIN lock state per device (kept in JS so the input isn't lost on redraws).
  const pinState = {};
  const getPin = (id) => { if (!pinState[id]) pinState[id] = { editing: false, val: '' }; return pinState[id]; };
  const togglePin = act(async (d) => {
    const on = !(d.pin && d.pin.enabled);
    if (on) { const ps = getPin(d.id); ps.editing = true; ps.val = (d.pin && d.pin.value) || ''; draw(); return; }
    await api('POST', '/api/device/pin', { id: d.id, enabled: false, pin: '' }); toast('App PIN removed');
  });
  const savePin = act(async (d) => {
    const ps = getPin(d.id);
    const val = ps.val.replace(/\D/g, '');
    if (val.length < 4) { toast('PIN must be at least 4 digits'); return; }
    await api('POST', '/api/device/pin', { id: d.id, enabled: true, pin: val });
    ps.editing = false; toast('App PIN saved');
  });
  const cancelPin = (d) => { const ps = getPin(d.id); ps.editing = false; draw(); };

  // A paired phone at rest: avatar, name, number, status, PIN, Edit / Remove.
  const showRow = (d) => {
    const ps = getPin(d.id);
    const pinOn = d.pin && d.pin.enabled;
    const pinRow = ps.editing
      ? h('.pinrow', null,
          h('input', { type: 'tel', maxLength: 10, placeholder: '4+ digit PIN', value: ps.val,
            'data-k': 'pin' + d.id,
            oninput: (e) => { ps.val = e.target.value.replace(/\D/g, ''); } }),
          h('button.main.sm', { onclick: () => savePin(d) }, 'Set'),
          h('button.link.sm', { onclick: () => cancelPin(d) }, 'Cancel'))
      : h('.pinrow', null,
          h('label.toggle', null,
            h('input', { type: 'checkbox', checked: pinOn, onchange: () => togglePin(d) }),
            h('span', null, 'App PIN lock')),
          pinOn ? h('.small.soft', null, 'PIN: ' + d.pin.value) : null,
          pinOn ? h('button.link.sm', { onclick: () => { ps.editing = true; ps.val = d.pin.value || ''; draw(); } }, 'Change') : null);
    return h('.devrow', null,
      h('.avatar.sm', { 'data-hue': hueOf(d) }, initials(d)),
      h('.grow', null,
        h('b', null, d.name || d.model),
        d.number ? h('.small.soft', null, d.number) : null,
        h('.small.soft', null, h('span.dot' + (d.online ? '.on' : ''), null),
          (d.online ? 'Online' : 'Offline, last seen ' + ago(d.lastSeen)) + (Number.isInteger(d.phone.battery) ? ` · ${d.phone.battery}%` : '')),
        d.name ? h('.small.faint', null, d.model) : null,
        pinRow),
      h('.row', null,
        h('button.link', { onclick: () => startEdit(d) }, 'Edit'),
        h('button.link.danger', { onclick: act(async () => {
          if (!confirm(`Remove ${d.name || d.model} and permanently delete all its notifications, SMS, calls, activity and screenshots? This cannot be undone.`)) return;
          await api('DELETE', '/api/device?device=' + d.id); toast('Phone removed and its history deleted');
        }) }, 'Remove')));
  };

  // The same row, in edit mode: name and number fields with Save / Cancel.
  const editRow = (d) => h('.devrow.editing', null,
    h('.avatar.sm', { 'data-hue': hueOf(d) }, initials(d)),
    h('.grow.editfields', null,
      h('input', { value: eName, maxLength: 40, placeholder: 'Name, e.g. Aarav', oninput: (e) => { eName = e.target.value; } }),
      h('input', { value: eNum, maxLength: 24, inputMode: 'tel', placeholder: 'Phone number', oninput: (e) => { eNum = e.target.value; } })),
    h('.row', null,
      h('button.main', { onclick: saveEdit }, 'Save'),
      h('button.link', { onclick: cancelEdit }, 'Cancel')));

  function draw() {
    const nameInput = h('input', { 'data-k': 'name', placeholder: 'Name, e.g. Aarav', maxLength: 40, value: nameVal, oninput: (e) => { nameVal = e.target.value; } });
    const numInput = h('input', { 'data-k': 'num', placeholder: 'Phone number', maxLength: 24, inputMode: 'tel', value: numVal, oninput: (e) => { numVal = e.target.value; } });
    // Keep focus/caret in the add-form inputs across background redraws (status ticks).
    const act0 = document.activeElement, keepK = act0 && box.contains(act0) ? act0.dataset.k : null;
    const caret = keepK ? act0.selectionStart : null;
    box.replaceChildren(...[
      // Every phone already paired, each manageable in place.
      devices.length ? h('.card', null, h('h2', null, devices.length > 1 ? `Your phones (${devices.length})` : 'Your phone'),
        h('.devlist', null, devices.map((d) => (editing === d.id ? editRow(d) : showRow(d))))) : null,
      // Add a phone. You can pair as many as you like — each gets its own code.
      h('.card', null, h('h2', null, devices.length ? 'Add another phone' : 'Connect a phone'),
        h('ol', null, h('li', null, 'On the phone, open ', h('a', { href: local ? '#' : address() + '/app', target: '_blank', style: 'font-weight:600' }, local ? 'the address in step 2, followed by /app' : address() + '/app'), ' in the browser. Follow the install guide, then open the app.'),
          h('li', null, 'Enter this address: ', h('a', { href: address(), target: '_blank', style: 'font-weight:600' }, address())),
          h('li', null, 'Enter the pairing code below.')),
        h('.fields2', null,
          h('label.field', null, 'Phone name (optional)', nameInput),
          h('label.field', null, 'Phone number (optional)', numInput)),
        shown ? h('div', null, h('.code', null, shown.code.slice(0, 4) + '-' + shown.code.slice(4)), h('p.small.soft', null, `Works once, until ${clock(shown.expires)}. Each phone needs its own code.`)) : null,
        h('button.main', { onclick: getCode }, shown ? 'Get a new code' : 'Get pairing code'),
        h('p.small', null, h('a', { href: '/app' }, 'Install guide & download'), h('span.soft', null, ' — step-by-step instructions for the phone.'))),
      h('.card', null, h('h2', null, 'Stored history'), h('p', null, `Records older than ${retentionDays} days are deleted automatically, for every phone.`)),
    ].filter(Boolean));
    if (keepK) { const el = box.querySelector(`[data-k="${keepK}"]`); if (el) { el.focus(); if (caret != null) try { el.setSelectionRange(caret, caret); } catch {} } }
  }
  draw();
  let count = devices.length;
  // Redraw when a phone is added or removed, or on status changes while not mid-edit (so typing isn't interrupted).
  onStatus = () => {
    if (devices.length !== count) { count = devices.length; shown = null; editing = 0; draw(); }
    else if (!editing) draw();
  };
}

// ---------- users management (admin only) ----------
function usersView(body) {
  const box = h('.stack');
  body.append(box);
  let userList = [], adding = false, newUser = '', newPw = '', newRole = 'user', resetting = 0, resetPw = '';

  const loadUsers = act(async () => {
    const data = await api('GET', '/api/users');
    userList = data.users || [];
    draw();
  });

  const addUser = act(async () => {
    await api('POST', '/api/users', { username: newUser, password: newPw, role: newRole });
    newUser = ''; newPw = ''; newRole = 'user'; adding = false;
    toast('User created');
    await loadUsers();
  });

  const deleteUser = (u) => act(async () => {
    if (!confirm('Delete user "' + u.username + '" and all their devices and data? This cannot be undone.')) return;
    await api('DELETE', '/api/users?id=' + u.id);
    toast('User deleted');
    await loadUsers();
  });

  const resetPassword = act(async () => {
    await api('POST', '/api/users/password', { id: resetting, password: resetPw });
    resetting = 0; resetPw = '';
    toast('Password changed');
    draw();
  });

  function draw() {
    box.replaceChildren(
      h('.card', null, h('h2', null, 'Users (' + userList.length + ')'),
        h('.devlist', null, userList.map((u) =>
          resetting === u.id
            ? h('.devrow.editing', null,
                h('.grow.editfields', null,
                  h('b', null, u.username + (u.role === 'admin' ? ' (admin)' : '')),
                  h('input', { type: 'password', placeholder: 'New password (8+ characters)', value: resetPw, oninput: (e) => { resetPw = e.target.value; } })),
                h('.row', null,
                  h('button.main', { onclick: resetPassword }, 'Set password'),
                  h('button.link', { onclick: () => { resetting = 0; draw(); } }, 'Cancel')))
            : h('.devrow', null,
                h('.avatar.sm', { 'data-hue': String(u.id % 6) }, (u.username[0] || '?').toUpperCase()),
                h('.grow', null,
                  h('b', null, u.username),
                  h('.small.soft', null, u.role === 'admin' ? 'Admin' : 'User'),
                  h('.small.faint', null, u.deviceCount + ' phone' + (u.deviceCount !== 1 ? 's' : ''))),
                h('.row', null,
                  h('button.link', { onclick: () => { resetting = u.id; resetPw = ''; draw(); } }, 'Password'),
                  u.id !== (currentUser && currentUser.id) ? h('button.link.danger', { onclick: deleteUser(u) }, 'Delete') : null))
        ))),
      adding
        ? h('.card', null, h('h2', null, 'New user'),
            h('.fields2', null,
              h('label.field', null, 'User name', h('input', { value: newUser, maxLength: 60, placeholder: 'e.g. teacher, nanny', oninput: (e) => { newUser = e.target.value; } })),
              h('label.field', null, 'Password (8+)', h('input', { type: 'password', value: newPw, placeholder: 'At least 8 characters', oninput: (e) => { newPw = e.target.value; } }))),
            h('label.field', null, 'Role',
              h('select', { onchange: (e) => { newRole = e.target.value; } },
                h('option', { value: 'user', selected: newRole === 'user' }, 'User (sees only their own phones)'),
                h('option', { value: 'admin', selected: newRole === 'admin' }, 'Admin (can manage all users)'))),
            h('.row', null,
              h('button.main', { onclick: addUser }, 'Create user'),
              h('button.link', { onclick: () => { adding = false; draw(); } }, 'Cancel')))
        : h('.card', null,
            h('button.main', { onclick: () => { adding = true; draw(); } }, 'Add a user'),
            h('p.small.soft', null, 'Each user has their own login and sees only the phones paired to them.'))
    );
  }
  loadUsers();
}

start();
