'use strict';
const $ = (s) => document.querySelector(s);
const show = (id, on) => { $(id).hidden = !on; };
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
let me = null;
let tab = 'chores';
let pollTimer = null;

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

async function api(url, opts) {
  const r = await fetch(url, { credentials: 'same-origin', ...opts });
  if (r.status === 401 && url !== '/api/login') { showLogin(); throw new Error('auth'); }
  return r;
}
const post = (url, body) => api(url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
});

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function money(v, cur) {
  const n = Number(v);
  try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur && cur.length === 3 ? cur : 'USD' }).format(n); }
  catch { return '$' + n.toFixed(2); }
}
const cents = (c) => money(c / 100, 'USD');
const when = (iso) => new Date(iso).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

/* ---------------- Colors ---------------- */
// [light mode, dark mode]. Each passes 4.5:1 contrast for button text in both modes.
// Keep the names in step with COLORS in prefs.js.
const COLORS = {
  blue: ['#3b5bdb', '#7b93ff'], purple: ['#7048e8', '#b197fc'], pink: ['#c2255c', '#f783ac'],
  red: ['#c92a2a', '#ff8787'], orange: ['#c2410c', '#ffa94d'], green: ['#2b7a3a', '#69db7c'],
  teal: ['#0b7285', '#3bc9db'], gray: ['#495057', '#adb5bd'],
};
const DEFAULT_THEME = { color: 'blue', mode: 'auto' };
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
const store = {
  get() { try { return JSON.parse(localStorage.getItem('fb-theme')) || null; } catch { return null; } },
  set(t) { try { t ? localStorage.setItem('fb-theme', JSON.stringify(t)) : localStorage.removeItem('fb-theme'); } catch { /* private mode */ } },
};
let myTheme = store.get() || DEFAULT_THEME, shownTheme = myTheme;

function applyTheme(t) {
  const color = COLORS[t && t.color] ? t.color : 'blue';
  const mode = ['light', 'dark'].includes(t && t.mode) ? t.mode : 'auto';
  shownTheme = { color, mode };
  const root = document.documentElement;
  root.style.setProperty('--acc-l', COLORS[color][0]);
  root.style.setProperty('--acc-d', COLORS[color][1]);
  if (mode === 'auto') delete root.dataset.theme; else root.dataset.theme = mode;
  const dark = mode === 'dark' || (mode === 'auto' && darkQuery.matches);
  document.querySelector('meta[name=theme-color]').setAttribute('content', COLORS[color][dark ? 1 : 0]);
}
darkQuery.addEventListener('change', () => applyTheme(shownTheme));
applyTheme(myTheme); // before anything loads, so there is no flash

async function loadMyTheme() {
  try {
    const r = await api('/api/prefs');
    if (!r.ok) return;
    const j = await r.json();
    myTheme = { color: j.color, mode: j.mode };
    store.set(myTheme);
    if (!viewingOther()) applyTheme(myTheme);
  } catch { /* keep what is showing */ }
}
// Parents see a child's colors while viewing that child on the Bank tab.
const viewingOther = () => !!me && me.role === 'parent' && tab === 'bank' && $('#picker').value !== me.name;
async function showThemeFor(name) {
  if (!name || name === me.name) return applyTheme(myTheme);
  try {
    const r = await api('/api/prefs?as=' + encodeURIComponent(name));
    if (r.ok) { const j = await r.json(); applyTheme({ color: j.color, mode: j.mode }); }
  } catch { /* ignore */ }
}

function drawColorPicker() {
  const box = $('#swatches');
  box.replaceChildren();
  Object.entries(COLORS).forEach(([name, [light, dark]]) => {
    const b = el('button');
    b.type = 'button';
    b.style.setProperty('--sw-l', light);
    b.style.setProperty('--sw-d', dark);
    b.setAttribute('aria-label', cap(name));
    b.setAttribute('aria-pressed', String(myTheme.color === name));
    b.onclick = () => saveTheme({ ...myTheme, color: name });
    box.append(b);
  });
  document.querySelectorAll('#modes button').forEach((b) => {
    b.setAttribute('aria-pressed', String(myTheme.mode === b.dataset.mode));
    b.onclick = () => saveTheme({ ...myTheme, mode: b.dataset.mode });
  });
}
async function saveTheme(t) {
  const before = myTheme;
  myTheme = t; store.set(t); applyTheme(t); drawColorPicker();
  if (viewingOther()) { $('#picker').value = me.name; loadBank(); } // you are looking at your own colors now
  const msg = $('#colorsMsg');
  msg.textContent = '';
  try {
    const r = await post('/api/prefs', t);
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'save');
    msg.textContent = 'Saved.';
  } catch (e) {
    if (e.message === 'auth') return;
    myTheme = before; store.set(before); applyTheme(before); drawColorPicker();
    msg.textContent = e.message === 'nodb' ? 'Colors cannot be saved yet (no database connected).' : 'Could not save. Try again.';
  }
}
$('#colorsBtn').addEventListener('click', () => {
  const box = $('#colorsBox'), open = box.hidden;
  box.hidden = !open;
  $('#colorsBtn').setAttribute('aria-expanded', String(open));
  if (open) { $('#colorsMsg').textContent = ''; drawColorPicker(); }
});

function showLogin() {
  me = null;
  myTheme = DEFAULT_THEME; store.set(null); applyTheme(DEFAULT_THEME); // the next person starts fresh
  show('#colorsBox', false); $('#colorsBtn').setAttribute('aria-expanded', 'false');
  clearInterval(pollTimer);
  show('#app', false); show('#login', true);
  $('#toTop').hidden = true;
}

async function start() {
  try {
    const r = await fetch('/api/me', { credentials: 'same-origin' });
    if (!r.ok) return showLogin();
    me = await r.json();
  } catch { return showLogin(); }
  show('#login', false); show('#app', true);
  $('#hello').textContent = 'Hi, ' + cap(me.name);
  loadMyTheme();

  const picker = $('#picker');
  picker.replaceChildren();
  if (me.role === 'parent' && me.people.length) {
    me.people.forEach((p) => picker.append(new Option(cap(p), p)));
    picker.value = me.people.includes(me.name) ? me.name : me.people[0];
    show('#pickerWrap', true);
  } else show('#pickerWrap', false);

  const who = $('#cWho');
  who.replaceChildren(new Option('Either child (first to tap)', ''));
  (me.kids || []).forEach((k) => who.append(new Option('Only ' + cap(k), k)));
  // One copy per child, each with the full pay, so every child does it and gets paid for it.
  if ((me.kids || []).length > 1) who.append(new Option('Each child (one each, full pay)', EACH));
  show('#choreForm', me.role === 'parent');
  show('#selfForm', me.role === 'child');
  show('#chargeForm', me.role === 'parent');
  if (me.role === 'parent') {
    const gc = $('#gChild');
    gc.replaceChildren(new Option('Pick a child', ''));
    (me.kids || []).forEach((k) => gc.append(new Option(cap(k), k)));
    if ((me.kids || []).length === 1) gc.value = me.kids[0];
    const gt = $('#gTo');
    gt.replaceChildren();
    (me.parents || []).forEach((p) => gt.append(new Option(cap(p), p)));
    gt.value = (me.parents || []).includes('mom') ? 'mom' : me.name;
  }
  $('#cRepeat').value = 'once';
  syncRepeat();
  setDefaultDue();
  $('#cHas2').checked = false;
  syncPart2();

  setupNotifications();
  setTab('chores');
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { if (!document.hidden && tab === 'chores' && me) loadChores(true); }, 30000);
}

function setTab(t) {
  tab = t;
  $('#tabChores').setAttribute('aria-selected', String(t === 'chores'));
  $('#tabBank').setAttribute('aria-selected', String(t === 'bank'));
  show('#viewChores', t === 'chores');
  show('#viewBank', t === 'bank');
  buildJump();
  if (me.role === 'parent') { if (t === 'bank') showThemeFor($('#picker').value); else applyTheme(myTheme); }
  if (t === 'chores') loadChores(); else loadBank();
}

/* ---------------- Bank ---------------- */
async function loadBank() {
  const box = $('#accounts');
  $('#appMsg').textContent = '';
  box.replaceChildren(el('p', 'empty', 'Loading...'));
  const as = me.role === 'parent' ? $('#picker').value : '';
  let data;
  try {
    const r = await api('/api/accounts' + (as ? '?as=' + encodeURIComponent(as) : ''));
    if (!r.ok) throw new Error();
    data = await r.json();
  } catch (e) {
    if (e.message === 'auth') return;
    box.replaceChildren();
    $('#appMsg').textContent = 'Could not reach the bank right now. Try again in a few minutes.';
    buildJump();
    return;
  }
  box.replaceChildren();
  if (!data.accounts.length) box.append(el('p', 'empty', 'No account is linked to this person yet.'));
  data.accounts.forEach((a) => {
    const card = el('div', 'card');
    if (data.accounts.length > 1) card.dataset.jump = a.name;
    card.append(el('p', 'acct', a.name), el('p', 'bal', money(a.balance, a.currency)));
    if (a.available != null && a.available !== a.balance)
      card.append(el('p', 'sub', 'Available ' + money(a.available, a.currency)));
    if (a.date) card.append(el('p', 'sub', 'Updated ' + new Date(a.date * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })));
    if (!a.transactions.length) card.append(el('p', 'empty',
      a.txNote === 'loading' ? 'Transactions are still loading. Check back in a few minutes.'
      : a.txNote ? 'Transactions are not available for this account.'
      : 'No transactions in the last 45 days.'));
    let lastDay = null;
    a.transactions.forEach((t) => {
      const day = t.posted ? new Date(t.posted * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) : 'Pending';
      if (day !== lastDay) { card.append(el('p', 'day', day)); lastDay = day; }
      const row = el('div', 'tx');
      const left = el('span', null, t.description);
      if (t.pending && t.posted) left.append(el('small', 'pend', 'Pending'));
      const n = Number(t.amount);
      const right = el('span', 'amt ' + (n >= 0 ? 'pos' : 'neg'), (n >= 0 ? '+' : '') + money(n, a.currency));
      row.append(left, right);
      card.append(row);
    });
    box.append(card);
  });
  buildJump();
}

/* ---------------- Chores ---------------- */
// Value of the "Each child" choice in the new chore form's Who can take it list.
const EACH = '*each';
const ERRORS = {
  taken: 'Someone already took that one.',
  limit: 'You are at your limit of chores at once. Finish one first.',
  expired: 'That chore has expired.',
  forbidden: 'That chore is not for you.',
  state: 'That chore changed. The list has been refreshed.',
  nochore: 'That chore is gone.',
  nocharge: 'That charge is gone.',
  nodb: 'Chores are not set up yet (no database connected).',
  db: 'The chore database is not reachable right now. Try again in a minute.',
  pending: 'You already have several waiting for a parent to check. Wait until they are looked at.',
  locked: 'That chore is already paid or closed, so it cannot be changed.',
};

// The value a datetime-local box wants, in this phone's own time.
function localInput(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function setDefaultDue() {
  const d = new Date(Date.now() + 86400e3);
  d.setHours(17, 0, 0, 0);
  $('#cDue').value = localInput(d);
  $('#c2Due').value = '';
}
// The day after `from` at 6 PM: a starting point for a second part's due time.
function dayAfter(from) {
  const d = isNaN(from) ? new Date(Date.now() + 86400e3) : new Date(from);
  d.setDate(d.getDate() + 1);
  d.setHours(18, 0, 0, 0);
  return d;
}
function syncPart2() {
  const on = $('#cHas2').checked;
  show('#part2Box', on);
  $('#c2Title').required = on;
  if (on && !$('#c2Due').value) $('#c2Due').value = localInput(dayAfter(new Date($('#cDue').value)));
}
$('#cHas2').addEventListener('change', syncPart2);

let lastChores = [];
let lastRecurring = [];
let lastCharges = [];
let limit = 3;
// A parent can have one chore open for editing ('c' + id, or 't' + id for a repeating chore),
// or one chore open to mark done for a child. While either is open the list is not redrawn
// by the 30-second refresh, so nothing typed is lost.
let editing = null;
let completing = null;

async function loadChores(quiet) {
  const msg = $('#choreMsg');
  if (!quiet) msg.textContent = '';
  let data;
  try {
    const r = await api('/api/chores');
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      msg.textContent = ERRORS[j.error] || 'Could not load chores. Try again in a minute.';
      return;
    }
    data = await r.json();
  } catch (e) { if (e.message !== 'auth' && !quiet) msg.textContent = 'Could not load chores. Check your connection.'; return; }
  msg.textContent = '';
  lastChores = data.chores;
  lastCharges = data.charges || [];
  limit = data.limit;
  // Do not redraw the list under someone who is typing in it (the pay box on a review card).
  const typing = document.activeElement;
  if (quiet && typing && typing.tagName === 'INPUT' && $('#chores').contains(typing)) return;
  if (quiet && (editing || completing)) return;
  if (me.role === 'parent') {
    try {
      const rr = await api('/api/chores/recurring');
      if (rr.ok) lastRecurring = (await rr.json()).recurring;
    } catch (e) { /* keep the old list */ }
  }
  renderChores();
}

function actionBtn(label, cls, fn) {
  const b = el('button', 'small ' + cls, label);
  b.type = 'button';
  b.addEventListener('click', async () => {
    b.disabled = true;
    await fn();
    b.disabled = false;
  });
  return b;
}

async function doAction(id, name, body) {
  const msg = $('#choreMsg');
  try {
    const r = await post(`/api/chores/${id}/${name}`, body);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      msg.textContent = ERRORS[j.error] || 'That did not work. Try again.';
    } else msg.textContent = '';
  } catch (e) { if (e.message !== 'auth') msg.textContent = 'Could not reach the server.'; }
  await loadChores(true);
}

function choreCard(c) {
  const card = el('div', 'card chore');
  const row = el('div', 'row');
  const t = el('span', 't', c.title);
  if (me.role === 'parent' && c.status === 'open') t.append(el('span', 'badge', c.assignedTo ? 'Only ' + cap(c.assignedTo) : 'Either child'));
  if (c.repeats && me.role === 'parent') t.append(el('span', 'badge', 'Repeats'));
  if (c.kind === 'self') t.append(el('span', 'badge', 'Reported by ' + cap(c.claimedBy)));
  if (c.part2) t.append(el('span', 'badge', '2 parts'));
  const awaitingPay = c.kind === 'self' && c.status === 'done';
  const noPay = c.kind === 'self' && c.status === 'declined';
  row.append(t, el('span', 'pay', noPay ? '' : awaitingPay ? (me.role === 'parent' ? 'You set the pay' : 'Parent sets the pay') : cents(c.amountCents)));
  card.append(row);
  if (c.details) {
    const d = el('details', 'instr');
    d.append(el('summary', null, 'Instructions'), el('div', null, c.details));
    if (c.status === 'claimed' && me.role === 'child') d.open = true;
    card.append(d);
  }
  const late = c.status === 'claimed' && new Date(nextDue(c)) < new Date();
  if (c.kind === 'self') card.append(el('p', 'meta', 'Reported ' + when(c.doneAt || c.dueAt)));
  else if (c.part2) partLines(card, c, late);
  else card.append(el('p', 'meta' + (late ? ' late' : ''), (late ? 'Overdue, was due ' : 'Due ') + when(c.dueAt)));
  if (c.claimedBy && me.role === 'parent' && c.kind !== 'self') card.append(el('p', 'meta', 'Taken by ' + cap(c.claimedBy)));
  if (c.reviewNote && c.status === 'claimed') card.append(el('p', 'note', 'Sent back: ' + c.reviewNote));
  if (c.status === 'declined') card.append(el('p', 'note', 'Not approved' + (c.reviewNote ? ': ' + c.reviewNote : '.')));
  return card;
}

/* ---------------- Two-part chores ---------------- */
// A chore can have a second part with its own due time (for example, bring the trash can back the next day).
// The child checks off part 1, then part 2. It goes to a parent to check, and pays, only after both.
const onPart2 = (c) => !!(c.part2 && c.part1DoneAt);
// The due time that matters right now: part 2's once part 1 is checked off.
const nextDue = (c) => (onPart2(c) ? c.part2.dueAt : c.dueAt);
function partLines(card, c, late) {
  const p1Done = !!c.part1DoneAt || ['done', 'approved', 'paid'].includes(c.status);
  const p2Done = !!c.doneAt && ['done', 'approved', 'paid'].includes(c.status);
  const line = (n, title, dueAt, doneAt, isDone, isLate) => {
    const text = 'Part ' + n + ': ' + title + ' - ' + (isDone
      ? 'done' + (doneAt ? ' ' + when(doneAt) : '')
      : (isLate ? 'overdue, was due ' : 'due ') + when(dueAt));
    return el('p', 'meta' + (isLate ? ' late' : ''), (isDone ? '\u2713 ' : '') + text);
  };
  card.append(line(1, c.title, c.dueAt, c.part1DoneAt, p1Done, late && !onPart2(c)));
  card.append(line(2, c.part2.title, c.part2.dueAt, c.doneAt, p2Done, late && onPart2(c)));
}

/* ---------------- Cleanup charges ---------------- */
// What a child still owes, oldest first. Chore pay goes to these in this order (the server does the same).
const OPEN = ['pending', 'cleaning', 'owed'];
const owedBy = (kid) => lastCharges.filter((g) => g.status === 'owed' && g.child === kid);
const leftOf = (list) => list.reduce((s, g) => s + g.leftCents, 0);
// How much of `earned` goes to each parent, and how much is still owed after that.
function splitPay(earned, list) {
  let left = earned;
  const to = {};
  list.forEach((g) => {
    const take = Math.min(left, g.leftCents);
    if (take > 0) { to[g.owedTo] = (to[g.owedTo] || 0) + take; left -= take; }
  });
  return { applied: earned - left, send: left, to, stillOwed: leftOf(list) - (earned - left) };
}
// "Mom $2.00 and Dad $1.00"
const perParent = (to) => Object.entries(to).map(([p, c]) => cap(p) + ' ' + cents(c)).join(' and ');
// Where the money goes: "Mom", or "Mom ($1.00) and Dad ($1.50)"
const toWho = (to) => { const e = Object.entries(to); return e.length === 1 ? cap(e[0][0]) : e.map(([p, c]) => cap(p) + ' (' + cents(c) + ')').join(' and '); };
function owedText(list) {
  const to = {};
  list.forEach((g) => { to[g.owedTo] = (to[g.owedTo] || 0) + g.leftCents; });
  return perParent(to);
}

function chargeCard(g) {
  const card = el('div', 'card chore');
  const row = el('div', 'row');
  const t = el('span', 't', g.title);
  t.append(el('span', 'badge', 'Cleanup'));
  row.append(t, el('span', 'pay' + (OPEN.includes(g.status) ? ' owe' : ''), '-' + cents(g.amountCents)));
  card.append(row);
  if (g.details) {
    const d = el('details', 'instr');
    d.append(el('summary', null, 'Note'), el('div', null, g.details));
    card.append(d);
  }
  const who = me.role === 'parent' ? cap(g.child) + ' pays ' + cap(g.owedTo) : 'You pay ' + cap(g.owedTo);
  card.append(el('p', 'meta', who + '. Charged ' + when(g.createdAt) + (g.createdBy !== g.owedTo ? ' by ' + cap(g.createdBy) : '') + '.'));
  if (g.status === 'pending') {
    const mins = Math.ceil((new Date(g.cleanBy) - Date.now()) / 60000);
    const by = new Date(g.cleanBy).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    card.append(el('p', 'meta late', mins > 0
      ? 'Clean it up by ' + by + ' (' + (mins >= 60 ? Math.floor(mins / 60) + ' hr ' + (mins % 60) + ' min' : mins + ' min') + ' left), or ' + (me.role === 'parent' ? 'it is owed.' : 'you pay this.')
      : 'Time is up.'));
  }
  if (g.status === 'cleaning') card.append(el('p', 'note', me.role === 'parent' ? cap(g.child) + ' says it is cleaned up. Check it, then tap below.' : 'You said it is cleaned up. Waiting for a parent to check.'));
  if (g.status === 'owed' && g.settledCents) card.append(el('p', 'meta', cents(g.settledCents) + ' paid so far, ' + cents(g.leftCents) + ' left.'));
  if (g.status === 'settled') card.append(el('p', 'meta', g.settledHow === 'pay' ? 'Paid off from chore pay.' : 'Paid off.'));
  if (g.status === 'cancelled') card.append(el('p', 'meta', g.settledHow === 'cleaned' ? 'Cleaned up in time, so the charge was removed.'
    : 'Dropped' + (g.settledCents ? ' after ' + cents(g.settledCents) + ' was paid.' : '.')));
  return card;
}
// Parent editing a charge: 'g' + id in `editing`, so the 30-second refresh leaves the form alone.
function withChargeEdit(decorate) {
  return (card, g) => {
    if (editing === 'g' + g.id) { shownEdit = true; card.append(chargeEditForm(g)); return; }
    if (decorate) decorate(card, g);
    card.append(actionBtn('Edit', 'alt', () => openTool('g' + g.id, null)));
  };
}
function chargeEditForm(g) {
  const form = el('form', 'toolForm');
  const k = 'g' + g.id;
  form.append(el('strong', null, 'Edit this charge'));
  const title = field(form, k + 'Title', 'What had to be cleaned up?', textBox(g.title, 80));
  let child = null, to = null;
  if (!g.settledCents) {
    child = field(form, k + 'Child', 'Who pays', kidPicker(g.child, 'Pick a child'));
    child.required = true;
  }
  const pay = field(form, k + 'Amount', 'Amount ($)', payBox(g.amountCents));
  pay.min = g.settledCents ? (g.settledCents / 100).toFixed(2) : '0.01';
  if (!g.settledCents) {
    to = document.createElement('select');
    (me.parents || []).forEach((p) => to.append(new Option(cap(p), p)));
    to.value = g.owedTo;
    field(form, k + 'To', 'Who gets paid', to);
  }
  if (g.settledCents) form.append(el('p', 'sub', cents(g.settledCents) + ' is already paid toward this, so who pays and who gets paid stay the same.'));
  const timer = document.createElement('select');
  const keep = g.status === 'pending' ? 'Keep the timer as it is' : g.status === 'cleaning' ? 'Keep it waiting for your check' : 'No timer (keep it owed)';
  timer.append(new Option(keep, ''));
  if (g.status !== 'owed') timer.append(new Option('Remove the timer (owed now)', '0'));
  if (!g.settledCents) [[5, '5 minutes'], [10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours']]
    .forEach(([m, l]) => timer.append(new Option((g.status === 'owed' ? 'Give ' : 'Restart with ') + l + ' to clean up', String(m))));
  field(form, k + 'Timer', 'Cleanup timer', timer);
  const details = field(form, k + 'Details', 'Note (optional, they will see it)', notesBox(g.details));
  form.append(el('p', 'sub', 'They will get a notice that it changed.'));
  const save = formButtons(form, 'Save changes');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = { title: title.value, details: details.value, amount: pay.value };
    if (child) body.child = child.value;
    if (to) body.owedTo = to.value;
    if (timer.value !== '') body.cleanMinutes = Number(timer.value);
    sendTool(form, save, `/api/chores/charges/${g.id}/edit`, body);
  });
  return form;
}

function chargeSection(box, title, list, decorate, short) {
  if (!list.length) return;
  box.append(jumpHeading(title, short, list.length));
  list.forEach((g) => { const card = chargeCard(g); decorate && decorate(card, g); box.append(card); });
}
async function doCharge(id, name) {
  const msg = $('#choreMsg');
  try {
    const r = await post(`/api/chores/charges/${id}/${name}`);
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      msg.textContent = j.error === 'state' ? 'That charge changed. The list has been refreshed.' : 'That did not work. Try again.';
    } else msg.textContent = '';
  } catch (e) { if (e.message !== 'auth') msg.textContent = 'Could not reach the server.'; }
  await loadChores(true);
}

function section(box, title, list, decorate, short) {
  if (!list.length) return;
  box.append(jumpHeading(title, short, list.length));
  list.forEach((c) => { const card = choreCard(c); decorate && decorate(card, c); box.append(card); });
}

/* ---------------- Parent: edit a chore, or mark it done for a child ---------------- */
let shownEdit = false, shownComplete = false;

// Wraps a section's buttons. While a card is being edited or marked done, it shows that form instead.
function parentTools(decorate, { edit, complete }) {
  return (card, c) => {
    if (edit && editing === 'c' + c.id) { shownEdit = true; card.append(choreEditForm(c)); return; }
    if (complete && completing === c.id) { shownComplete = true; card.append(completeForm(c)); return; }
    if (decorate) decorate(card, c);
    if (complete) card.append(actionBtn('Mark done', 'alt', () => openTool(null, c.id)));
    if (edit) card.append(actionBtn('Edit', 'alt', () => openTool('c' + c.id, null)));
  };
}
function openTool(edit, complete) {
  editing = edit; completing = complete;
  $('#choreMsg').textContent = '';
  renderChores();
  const f = $('#chores .toolForm, #recurring .toolForm');
  if (f) { f.scrollIntoView({ behavior: motion(), block: 'nearest' }); const first = f.querySelector('input,select,textarea'); if (first) first.focus({ preventScroll: true }); }
}
function closeTool() {
  editing = null; completing = null;
  if (document.activeElement && $('#viewChores').contains(document.activeElement)) document.activeElement.blur(); // else the refresh waits for typing to stop
  loadChores(true);
}

function field(form, id, label, input) {
  const lab = el('label', null, label);
  lab.htmlFor = id; input.id = id;
  form.append(lab, input);
  return input;
}
function textBox(value, max) {
  const i = document.createElement('input');
  i.maxLength = max; i.required = true; i.value = value || '';
  return i;
}
function payBox(centsValue) {
  const i = document.createElement('input');
  i.type = 'number'; i.inputMode = 'decimal'; i.min = '0'; i.max = '500'; i.step = '0.01'; i.required = true;
  i.value = (centsValue / 100).toFixed(2);
  return i;
}
function notesBox(value) {
  const t = document.createElement('textarea');
  t.maxLength = 1500; t.rows = 4; t.value = value || '';
  return t;
}
function kidPicker(value, firstLabel) {
  const s = document.createElement('select');
  s.append(new Option(firstLabel, ''));
  (me.kids || []).forEach((k) => s.append(new Option(cap(k), k)));
  s.value = value || '';
  return s;
}
function formButtons(form, saveLabel) {
  const save = el('button', 'small', saveLabel); save.type = 'submit';
  const cancel = el('button', 'small alt', 'Cancel'); cancel.type = 'button';
  cancel.addEventListener('click', closeTool);
  form.append(save, cancel);
  return save;
}
async function sendTool(form, save, url, body) {
  const msg = $('#choreMsg');
  save.disabled = true;
  try {
    const r = await post(url, body);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      msg.textContent = j.message || ERRORS[j.error] || 'That did not work. Try again.';
      save.disabled = false;
      if (r.status === 409 || r.status === 404) closeTool(); // it changed underneath us; show the fresh list
      return;
    }
    msg.textContent = '';
  } catch (e) { if (e.message !== 'auth') msg.textContent = 'Could not reach the server.'; save.disabled = false; return; }
  closeTool();
}

// The second part's fields on an edit form. `cur` is the current second part (or null).
// canToggle: whether it can be added or removed (false once part 1 is done, or after it was sent to check).
// Returns read(): { part2 } where part2 is null for none, or { error }. With nothing to show, read() returns {}.
function part2Fields(form, k, cur, { repeating, canToggle, firstDue }) {
  if (!cur && !canToggle) return () => ({});
  let has = null;
  if (canToggle) {
    const lab = el('label', 'check');
    has = document.createElement('input');
    has.type = 'checkbox'; has.id = k + 'Has2'; has.checked = !!cur;
    lab.append(has, 'Has a second part (like bringing the trash can back the next day)');
    form.append(lab);
  }
  const box = el('div');
  form.append(box);
  const title = field(box, k + 'P2Title', 'Second part', textBox(cur ? cur.title : '', 80));
  let due = null, dueT = null, day = null;
  if (repeating) {
    const two = el('div', 'two'), a = el('div'), b = el('div');
    two.append(a, b); box.append(two);
    dueT = field(a, k + 'P2Time', 'Second part due by', document.createElement('input'));
    dueT.type = 'time'; dueT.value = cur ? cur.dueTime : '18:00';
    day = field(b, k + 'P2Day', 'On', document.createElement('select'));
    day.append(new Option('The next day', 'next'), new Option('The same day', 'same'));
    day.value = cur && !cur.nextDay ? 'same' : 'next';
  } else {
    due = field(box, k + 'P2Due', 'Second part due', document.createElement('input'));
    due.type = 'datetime-local';
    due.value = localInput(cur ? new Date(cur.dueAt) : dayAfter(firstDue ? firstDue() : NaN));
  }
  const sync = () => { const on = !has || has.checked; box.hidden = !on; title.required = on; if (dueT) dueT.required = on; if (due) due.required = on; };
  if (has) has.addEventListener('change', sync);
  sync();
  return () => {
    if (has && !has.checked) return { part2: null };
    if (repeating) return { part2: { title: title.value, dueTime: dueT.value, nextDay: day.value === 'next' } };
    const d = new Date(due.value);
    if (isNaN(d)) return { error: 'Pick a due date and time for the second part.' };
    return { part2: { title: title.value, dueAt: d.toISOString() } };
  };
}

function choreEditForm(c) {
  const form = el('form', 'toolForm');
  const k = 'e' + c.id;
  const self = c.kind === 'self';
  form.append(el('strong', null, 'Edit this chore'));
  const title = field(form, k + 'Title', self ? 'What they did' : 'Chore', textBox(c.title, 80));
  const details = field(form, k + 'Details', 'Instructions (optional)', notesBox(c.details));
  const pay = self && c.status === 'done' ? null : field(form, k + 'Amount', 'Pay ($)', payBox(c.amountCents));
  const who = !self && c.status === 'open' ? field(form, k + 'Who', 'Who can take it', kidPicker(c.assignedTo, 'Either child (first to tap)')) : null;
  let due = null;
  if (!self) { due = field(form, k + 'Due', 'Due', document.createElement('input')); due.type = 'datetime-local'; due.required = true; due.value = localInput(new Date(c.dueAt)); }
  const readP2 = self ? () => ({}) : part2Fields(form, k, c.part2, {
    repeating: false,
    canToggle: c.status === 'open' || (c.status === 'claimed' && !c.part1DoneAt),
    firstDue: () => (due ? new Date(due.value) : NaN),
  });
  if (c.part2 && c.part1DoneAt && c.status === 'claimed') form.append(el('p', 'sub', 'Part 1 is already done, so the second part stays. You can still rename it or change when it is due.'));
  if (self && c.status === 'done') form.append(el('p', 'sub', 'You set the pay when you approve it.'));
  if (c.repeats) form.append(el('p', 'sub', 'This changes only today\'s copy. To change future days, edit it under Repeating chores.'));
  if (c.claimedBy && c.status !== 'open') form.append(el('p', 'sub', cap(c.claimedBy) + ' will get a notice that it changed.'));
  const save = formButtons(form, 'Save changes');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = { title: title.value, details: details.value };
    if (pay) body.amount = pay.value;
    if (who) body.assignedTo = who.value || null;
    if (due) {
      const d = new Date(due.value);
      if (isNaN(d)) { $('#choreMsg').textContent = 'Pick a due date and time.'; return; }
      body.dueAt = d.toISOString();
    }
    const p2 = readP2();
    if (p2.error) { $('#choreMsg').textContent = p2.error; return; }
    if ('part2' in p2) body.part2 = p2.part2;
    else if (c.part2) body.part2 = { title: c.part2.title, dueAt: c.part2.dueAt };
    sendTool(form, save, `/api/chores/${c.id}/edit`, body);
  });
  return form;
}

function completeForm(c) {
  const form = el('form', 'toolForm');
  const k = 'm' + c.id;
  const pick = c.claimedBy || c.assignedTo || ((me.kids || []).length === 1 ? me.kids[0] : '');
  form.append(el('strong', null, 'Mark done for a child'));
  const who = field(form, k + 'Who', 'Who did it?', kidPicker(pick, 'Pick a child'));
  who.required = true;
  form.append(el('p', 'sub', c.amountCents
    ? 'This approves it right away, with nothing for them to tap. It then waits under Pay with the others until you mark it paid.'
    : 'This approves it right away, with nothing for them to tap. It has no pay, so it closes.'));
  const save = formButtons(form, 'Mark done and approve');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!who.value) { $('#choreMsg').textContent = 'Pick which child did it.'; who.focus(); return; }
    sendTool(form, save, `/api/chores/${c.id}/complete`, { child: who.value });
  });
  return form;
}

function templateEditForm(t) {
  const form = el('form', 'toolForm');
  const k = 'r' + t.id;
  form.append(el('strong', null, 'Edit this repeating chore'));
  const title = field(form, k + 'Title', 'Chore', textBox(t.title, 80));
  const details = field(form, k + 'Details', 'Instructions (optional)', notesBox(t.details));
  const pay = field(form, k + 'Amount', 'Pay ($)', payBox(t.amountCents));
  const who = field(form, k + 'Who', 'Who can take it', kidPicker(t.assignedTo, 'Either child (first to tap)'));
  const lab = el('label', null, 'Days'); form.append(lab);
  const days = el('div', 'days'); days.setAttribute('role', 'group'); days.setAttribute('aria-label', 'Days');
  const boxes = DAY.map((name, n) => {
    const l = el('label'); const x = document.createElement('input');
    x.type = 'checkbox'; x.value = String(n); x.checked = t.days.includes(n);
    l.append(x, name); days.append(l);
    return x;
  });
  form.append(days);
  const two = el('div', 'two'), a = el('div'), b = el('div');
  two.append(a, b); form.append(two);
  const postT = field(a, k + 'Post', 'Appears at', document.createElement('input')); postT.type = 'time'; postT.value = t.postTime; postT.required = true;
  const dueT = field(b, k + 'Due', 'Due by', document.createElement('input')); dueT.type = 'time'; dueT.value = t.dueTime; dueT.required = true;
  const readP2 = part2Fields(form, k, t.part2, { repeating: true, canToggle: true });
  form.append(el('p', 'sub', 'Future days use these details. Today\'s copy changes too if nobody has taken it yet.'));
  const save = formButtons(form, 'Save changes');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const picked = boxes.filter((x) => x.checked).map((x) => Number(x.value));
    if (!picked.length) { $('#choreMsg').textContent = 'Pick at least one day.'; return; }
    const p2 = readP2();
    sendTool(form, save, `/api/chores/recurring/${t.id}/edit`, {
      title: title.value, details: details.value, amount: pay.value, assignedTo: who.value || null,
      days: picked, postTime: postT.value, dueTime: dueT.value, part2: p2.part2 || null,
    });
  });
  return form;
}

function renderChores() {
  const box = $('#chores');
  box.replaceChildren();
  const by = (s) => lastChores.filter((c) => c.status === s);
  shownEdit = false; shownComplete = false;

  if (me.role === 'parent') {
    section(box, 'Waiting for your review', by('done'), parentTools((card, c) => {
      if (c.kind === 'self') {
        card.append(el('p', 'meta', cap(c.claimedBy) + ' did this on their own. It was not on the list.'));
        const lab = el('label', null, 'Pay for this ($, enter 0 for none)');
        const amt = document.createElement('input');
        amt.type = 'number'; amt.inputMode = 'decimal'; amt.min = '0'; amt.max = '500'; amt.step = '0.01';
        amt.id = 'pay' + c.id; lab.htmlFor = amt.id;
        card.append(lab, amt);
        card.append(actionBtn('Approve', '', async () => {
          if (amt.value.trim() === '') { $('#choreMsg').textContent = 'Enter the pay first. Use 0 if there is none.'; amt.focus(); return; }
          await doAction(c.id, 'approve', { amount: amt.value });
        }));
        card.append(actionBtn('Decline', 'alt', async () => {
          const note = prompt('Why not? (optional, they will see it)');
          if (note === null) return;
          await doAction(c.id, 'decline', { note });
        }));
        return;
      }
      card.append(el('p', 'meta', cap(c.claimedBy) + (c.part2 ? ' says both parts are done.' : ' says it is done.')));
      card.append(actionBtn('Approve', '', () => doAction(c.id, 'approve')));
      card.append(actionBtn('Send back', 'alt', async () => {
        const note = prompt('What needs fixing? (optional)');
        if (note === null) return;
        await doAction(c.id, 'return', { note });
      }));
    }, { edit: true }), 'To review');
    // Cleanup charges with a timer still running, or waiting for a parent to check the cleanup.
    const timers = lastCharges.filter((g) => g.status === 'cleaning').concat(lastCharges.filter((g) => g.status === 'pending'));
    chargeSection(box, 'Cleanup timers', timers, withChargeEdit((card, g) => {
      card.append(actionBtn(g.status === 'cleaning' ? 'Looks good, remove charge' : 'Cleaned up, remove charge', '', () => doCharge(g.id, 'clean-ok')));
      if (g.status === 'cleaning') card.append(actionBtn('Not clean yet', 'alt', () => doCharge(g.id, 'clean-no')));
      card.append(actionBtn('Drop charge', 'alt', async () => {
        if (!confirm('Drop "' + g.title + '"? ' + cap(g.child) + ' will not owe anything for it.')) return;
        await doCharge(g.id, 'cancel');
      }));
    }), 'Timers');
    // Approved chores, one group per child, with a total and a button to mark the whole group paid.
    const approved = by('approved');
    [...new Set(approved.map((c) => c.claimedBy))].forEach((kid) => {
      const group = approved.filter((c) => c.claimedBy === kid);
      const total = group.reduce((s, c) => s + (c.amountCents || 0), 0);
      section(box, 'Pay ' + cap(kid) + ': ' + cents(total) + ' (' + group.length + (group.length === 1 ? ' chore)' : ' chores)'), group, parentTools((card, c) => {
        card.append(actionBtn('Mark paid', 'alt', () => doAction(c.id, 'paid')));
      }, { edit: true }), 'Pay ' + cap(kid));
      const owed = owedBy(kid);
      const sp = splitPay(total, owed);
      let howTo;
      if (!sp.applied) howTo = 'Send ' + cents(total) + ' to ' + cap(kid) + ' in the Arvest app, then tap below.';
      else if (sp.send) howTo = cap(kid) + ' owes ' + owedText(owed) + ' for cleanups, so ' + cents(sp.applied) + ' of this goes to ' + toWho(sp.to)
        + '. Send ' + cents(sp.send) + ' to ' + cap(kid) + ' in the Arvest app, then tap below.';
      else howTo = 'All ' + cents(total) + ' goes to ' + toWho(sp.to) + ' for ' + cap(kid) + '\'s cleanups, so send ' + cap(kid) + ' nothing. Tap below.'
        + (sp.stillOwed ? ' ' + cap(kid) + ' will still owe ' + cents(sp.stillOwed) + '.' : '');
      box.append(el('p', 'meta', howTo));
      const label = sp.applied ? 'Mark all paid (send ' + cents(sp.send) + ')' : 'Mark all paid (' + cents(total) + ')';
      box.append(actionBtn(label, '', async () => {
        const ask = 'Mark ' + group.length + (group.length === 1 ? ' chore' : ' chores') + ' paid for ' + cap(kid) + ' (' + cents(total) + ')?'
          + (sp.applied ? ' ' + cents(sp.applied) + ' goes to what they owe, and you send them ' + cents(sp.send) + '.' : '');
        if (!confirm(ask)) return;
        try {
          const r = await post('/api/chores/pay-all', { child: kid, ids: group.map((c) => c.id), chargeIds: owed.map((g) => g.id) });
          $('#choreMsg').textContent = r.ok ? '' : 'That did not work. Try again.';
        } catch (e) { if (e.message !== 'auth') $('#choreMsg').textContent = 'Could not reach the server.'; }
        await loadChores(true);
      }));
    });
    // What each child owes for cleanups, one group per child.
    [...new Set(lastCharges.filter((g) => g.status === 'owed').map((g) => g.child))].forEach((kid) => {
      const owed = owedBy(kid);
      chargeSection(box, cap(kid) + ' owes ' + cents(leftOf(owed)), owed, withChargeEdit((card, g) => {
        card.append(actionBtn('Paid off another way', 'alt', async () => {
          if (!confirm('Mark "' + g.title + '" paid off? Use this if ' + cap(kid) + ' paid ' + cap(g.owedTo) + ' some other way, so it does not come out of chore pay.')) return;
          await doCharge(g.id, 'direct');
        }));
        card.append(actionBtn('Drop charge', 'alt', async () => {
          if (!confirm('Drop "' + g.title + '"? ' + cap(kid) + ' will not owe the ' + cents(g.leftCents) + ' that is left.')) return;
          await doCharge(g.id, 'cancel');
        }));
      }), cap(kid) + ' owes');
      box.append(el('p', 'meta', 'This comes out of ' + cap(kid) + '\'s next chore pay when you tap Mark all paid.'));
    });
    section(box, 'In progress', by('claimed'), parentTools((card, c) => {
      if (onPart2(c)) card.append(el('p', 'meta', 'Part 1 is done. Waiting on part 2.'));
      card.append(actionBtn('Release to list', 'alt', () => doAction(c.id, 'release')));
      card.append(actionBtn('Cancel', 'alt', () => doAction(c.id, 'cancel')));
    }, { edit: true, complete: true }), 'In progress');
    section(box, 'Open', by('open'), parentTools((card, c) => {
      card.append(actionBtn('Cancel', 'alt', () => doAction(c.id, 'cancel')));
    }, { edit: true, complete: true }));
    const old = lastChores.filter((c) => ['paid', 'expired', 'cancelled', 'declined'].includes(c.status));
    section(box, 'Recent (last 30 days)', old, (card, c) => {
      const tools = parentTools((card2) => {
        card2.append(el('p', 'meta', cap(c.status) + (c.claimedBy ? ' - ' + cap(c.claimedBy) : '')));
        if (c.status === 'expired' || c.status === 'cancelled') card2.append(actionBtn('Repost', 'alt', () => repost(c)));
        card2.append(actionBtn('Delete', 'alt', async () => {
          if (!confirm('Remove "' + c.title + '" from the list?')) return;
          await doAction(c.id, 'delete');
        }));
      }, { complete: c.status === 'expired' && c.kind !== 'self' }); // a child did an expired chore after all
      tools(card, c);
    }, 'Recent');
    const oldCharges = lastCharges.filter((g) => !OPEN.includes(g.status));
    chargeSection(box, 'Recent cleanup charges', oldCharges, (card, g) => {
      card.append(actionBtn('Delete', 'alt', async () => {
        if (!confirm('Remove "' + g.title + '" from the list?')) return;
        await doCharge(g.id, 'delete');
      }));
    }, 'Recent charges');
    const finished = old.length + oldCharges.length;
    if (finished) {
      const clr = actionBtn('Clear all finished (' + finished + ')', 'alt', async () => {
        if (!confirm('Remove all ' + finished + ' finished chores and charges from the list? Open, unpaid and owed ones stay.')) return;
        try {
          const r = await post('/api/chores/clear-finished');
          $('#choreMsg').textContent = r.ok ? '' : 'That did not work. Try again.';
        } catch (e) { if (e.message !== 'auth') $('#choreMsg').textContent = 'Could not reach the server.'; }
        await loadChores(true);
      });
      box.append(clr);
    }
  } else {
    const mine = by('claimed');
    // A two-part chore with part 1 done no longer counts toward the limit (the server counts the same way).
    const holding = mine.filter((c) => !onPart2(c)).length;
    const owed = owedBy(me.name);
    const waiting = by('approved').reduce((s, c) => s + (c.amountCents || 0), 0);
    if (owed.length) {
      // Chore balance: pay waiting for them, minus what they owe for cleanups. It can go below zero.
      const bal = waiting - leftOf(owed);
      const card = el('div', 'card');
      card.dataset.jump = 'Balance';
      card.append(el('p', 'acct', 'Your chore balance'), el('p', 'balance' + (bal < 0 ? ' neg' : ''), (bal < 0 ? '-' : '') + cents(Math.abs(bal))));
      card.append(el('p', 'sub', 'You owe ' + owedText(owed) + ' for cleanups. It comes out of your chore pay'
        + (bal < 0 ? ', so do chores to earn it back.' : '.')));
      box.append(card);
    }
    chargeSection(box, 'Clean up to cancel', lastCharges.filter((g) => g.status === 'pending' || g.status === 'cleaning'), (card, g) => {
      if (g.status === 'pending' && new Date(g.cleanBy) > Date.now()) card.append(actionBtn('I cleaned it up', '', () => doCharge(g.id, 'cleaned')));
    }, 'Clean up');
    chargeSection(box, 'You owe', owed, null, 'You owe');
    section(box, 'Available', by('open'), (card, c) => {
      const full = holding >= limit;
      const b = actionBtn(full ? 'At your limit' : 'Take it', '', async () => {
        await doAction(c.id, 'claim');
      });
      b.disabled = full;
      card.append(b);
    }, 'Available');
    section(box, 'Mine', mine, (card, c) => {
      if (!c.part2) { card.append(actionBtn('Mark done', '', () => doAction(c.id, 'done'))); return; }
      if (!onPart2(c)) {
        card.append(el('p', 'sub', 'You get paid after both parts are done and a parent checks them.'));
        card.append(actionBtn('Part 1 done', '', () => doAction(c.id, 'done', { part: 1 })));
      } else card.append(actionBtn('Part 2 done', '', () => doAction(c.id, 'done', { part: 2 })));
    });
    section(box, 'Waiting for a parent to check', by('done'), null, 'Waiting');
    section(box, 'Approved, waiting to be paid', by('approved'), null, 'Approved');
    section(box, 'Paid', by('paid'));
    section(box, 'Not approved', by('declined'));
    chargeSection(box, 'Finished charges', lastCharges.filter((g) => !OPEN.includes(g.status)), null, 'Finished');
  }
  renderRecurring();
  // A chore that was being edited or marked done may have changed or gone (paid, cancelled) meanwhile.
  if (editing && !shownEdit) editing = null;
  if (completing && !shownComplete) completing = null;
  if (!box.children.length) box.append(el('p', 'empty', me.role === 'parent' ? 'No chores yet. Post one above.' : 'No chores right now.'));
  buildJump();
}

const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function clock(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return ((h + 11) % 12 + 1) + ':' + String(m).padStart(2, '0') + (h < 12 ? ' AM' : ' PM');
}
function daysText(d) {
  if (d.length === 7) return 'Every day';
  if (d.join() === '1,2,3,4,5') return 'Weekdays';
  return d.map((n) => DAY[n]).join(', ');
}

async function doRecurring(id, name, body) {
  const msg = $('#choreMsg');
  try {
    const r = await post(`/api/chores/recurring/${id}/${name}`, body);
    if (!r.ok) msg.textContent = 'That did not work. Try again.'; else msg.textContent = '';
  } catch (e) { if (e.message !== 'auth') msg.textContent = 'Could not reach the server.'; }
  await loadChores(true);
}

function renderRecurring() {
  const box = $('#recurring');
  box.replaceChildren();
  if (me.role !== 'parent' || !lastRecurring.length) return;
  box.append(jumpHeading('Repeating chores', 'Repeating', lastRecurring.length));
  lastRecurring.forEach((t) => {
    const card = el('div', 'card chore');
    const row = el('div', 'row');
    const title = el('span', 't', t.title);
    if (!t.active) title.append(el('span', 'badge', 'Paused'));
    row.append(title, el('span', 'pay', cents(t.amountCents)));
    card.append(row);
    card.append(el('p', 'meta', daysText(t.days) + ' - appears ' + clock(t.postTime) + ', due ' + clock(t.dueTime)));
    if (t.part2) card.append(el('p', 'meta', 'Then: ' + t.part2.title + ', due ' + clock(t.part2.dueTime) + (t.part2.nextDay ? ' the next day' : ' the same day')));
    card.append(el('p', 'meta', t.assignedTo ? 'Only ' + cap(t.assignedTo) : 'Either child'));
    if (editing === 't' + t.id) { shownEdit = true; card.append(templateEditForm(t)); box.append(card); return; }
    card.append(actionBtn('Edit', 'alt', () => openTool('t' + t.id, null)));
    card.append(actionBtn(t.active ? 'Pause' : 'Resume', 'alt', () => doRecurring(t.id, 'pause', { active: !t.active })));
    card.append(actionBtn('Delete', 'alt', async () => {
      if (!confirm('Delete "' + t.title + '"? Copies already on the list that nobody has taken will be cancelled.')) return;
      await doRecurring(t.id, 'delete');
    }));
    box.append(card);
  });
}

function repost(c) {
  $('#cTitle').value = c.title;
  $('#cDetails').value = c.details || '';
  $('#cAmount').value = (c.amountCents / 100).toFixed(2);
  $('#cWho').value = c.assignedTo || '';
  setDefaultDue();
  $('#cHas2').checked = !!c.part2;
  $('#c2Title').value = c.part2 ? c.part2.title : '';
  syncPart2();
  $('#choreForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('#cTitle').focus();
}

function syncRepeat() {
  const v = $('#cRepeat').value;
  show('#onceBox', v === 'once');
  show('#repeatBox', v !== 'once');
  show('#daysBox', v === 'pick');
  show('#p2Once', v === 'once');
  show('#p2Repeat', v !== 'once');
  $('#choreSubmit').textContent = v === 'once' ? 'Post chore' : 'Save repeating chore';
}
$('#cRepeat').addEventListener('change', syncRepeat);

$('#selfForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#choreMsg');
  msg.textContent = '';
  try {
    const r = await post('/api/chores/self', { title: $('#sTitle').value, details: $('#sDetails').value });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { msg.textContent = j.message || ERRORS[j.error] || 'Could not send that.'; return; }
    $('#sTitle').value = ''; $('#sDetails').value = '';
  } catch (err) { if (err.message !== 'auth') msg.textContent = 'Could not reach the server.'; return; }
  loadChores(true);
});

$('#chargeForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#choreMsg');
  msg.textContent = '';
  if (!$('#gChild').value) { msg.textContent = 'Pick which child pays.'; $('#gChild').focus(); return; }
  const body = { title: $('#gTitle').value, details: $('#gDetails').value, amount: $('#gAmount').value, child: $('#gChild').value, owedTo: $('#gTo').value, cleanMinutes: Number($('#gTimer').value) };
  const btn = $('#chargeForm button[type=submit]');
  btn.disabled = true;
  try {
    const r = await post('/api/chores/charges', body);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { msg.textContent = j.message || ERRORS[j.error] || 'Could not add that charge.'; btn.disabled = false; return; }
    $('#gTitle').value = ''; $('#gDetails').value = ''; $('#gAmount').value = '';
  } catch (err) { if (err.message !== 'auth') msg.textContent = 'Could not reach the server.'; btn.disabled = false; return; }
  btn.disabled = false;
  loadChores(true);
});

$('#choreForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('#choreMsg');
  msg.textContent = '';
  msg.classList.remove('ok');
  const mode = $('#cRepeat').value;
  const whoVal = $('#cWho').value;
  let url = '/api/chores', body = {
    title: $('#cTitle').value, details: $('#cDetails').value, amount: $('#cAmount').value,
    assignedTo: whoVal && whoVal !== EACH ? whoVal : null,
  };
  if (whoVal === EACH) body.eachChild = true;
  if (mode === 'once') {
    const due = new Date($('#cDue').value);
    if (isNaN(due)) { msg.textContent = 'Pick a due date and time.'; return; }
    body.dueAt = due.toISOString();
    if ($('#cHas2').checked) {
      const due2 = new Date($('#c2Due').value);
      if (isNaN(due2)) { msg.textContent = 'Pick a due date and time for the second part.'; return; }
      body.part2 = { title: $('#c2Title').value, dueAt: due2.toISOString() };
    }
  } else {
    url = '/api/chores/recurring';
    body.days = mode === 'daily' ? [0, 1, 2, 3, 4, 5, 6]
      : mode === 'weekdays' ? [1, 2, 3, 4, 5]
      : [...document.querySelectorAll('input[name=day]:checked')].map((x) => Number(x.value));
    body.postTime = $('#cPost').value;
    body.dueTime = $('#cDueTime').value;
    if (!body.days.length) { msg.textContent = 'Pick at least one day.'; return; }
    if ($('#cHas2').checked) body.part2 = { title: $('#c2Title').value, dueTime: $('#c2DueTime').value, nextDay: $('#c2Day').value === 'next' };
  }
  try {
    const r = await post(url, body);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { msg.textContent = j.message || ERRORS[j.error] || 'Could not post that chore.'; return; }
    $('#cTitle').value = ''; $('#cDetails').value = ''; $('#cAmount').value = ''; $('#cWho').value = '';
    document.querySelectorAll('input[name=day]').forEach((x) => { x.checked = false; });
    $('#cHas2').checked = false; $('#c2Title').value = '';
    setDefaultDue();
    syncPart2();
  } catch (err) { if (err.message !== 'auth') msg.textContent = 'Could not reach the server.'; return; }
  loadChores(true);
});

/* ---------------- Notifications ---------------- */
const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const installed = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let pushKey = null;

async function currentSub() {
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}
async function setupNotifications() {
  const box = $('#notifBox');
  box.hidden = true;
  try {
    const k = await (await api('/api/push/key')).json();
    if (!k.enabled) return;
    pushKey = k.key;
  } catch { return; }
  box.hidden = false;
  const text = $('#notifText'), btn = $('#notifBtn'), test = $('#notifTest');
  btn.hidden = false; test.hidden = true;
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)) {
    btn.hidden = true;
    text.textContent = isIos && !installed
      ? 'On iPhone, tap Share, then Add to Home Screen, then open Family Bank from that icon. The Turn on button appears there.'
      : 'This browser cannot show notifications.';
    return;
  }
  if (Notification.permission === 'denied') {
    btn.hidden = true;
    text.textContent = 'Notifications are blocked for this app. Turn them on in your phone settings, then reopen the app.';
    return;
  }
  const sub = await currentSub().catch(() => null);
  const on = !!sub && Notification.permission === 'granted';
  if (on) await post('/api/push/subscribe', { subscription: sub.toJSON() }).catch(() => {}); // keeps this phone tied to this person
  text.textContent = on
    ? (me.role === 'parent' ? 'On. You will be told when a chore is ready to check.' : 'On. You will be told about new chores and when you get paid.')
    : (me.role === 'parent' ? 'Get a buzz when a child finishes a chore.' : 'Get a buzz for new chores and when you get paid.');
  btn.textContent = on ? 'Turn off' : 'Turn on';
  test.hidden = !on;
  btn.onclick = async () => {
    btn.disabled = true;
    try { on ? await turnOffPush() : await turnOnPush(); } catch (e) {
      if (e.message !== 'auth') text.textContent = 'That did not work. Try again.';
      btn.disabled = false; return;
    }
    btn.disabled = false;
    setupNotifications();
  };
  test.onclick = async () => {
    test.disabled = true;
    try {
      const r = await post('/api/push/test');
      const j = await r.json().catch(() => ({}));
      text.textContent = j.sent ? 'Sent. It should arrive in a few seconds.' : 'Nothing was sent. Turn it off and on again.';
    } catch (e) { /* ignore */ }
    test.disabled = false;
  };
}
async function turnOnPush() {
  if ((await Notification.requestPermission()) !== 'granted') throw new Error('denied');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(pushKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)) });
  const r = await post('/api/push/subscribe', { subscription: sub.toJSON() });
  if (!r.ok) throw new Error('server');
}
async function turnOffPush() {
  const sub = await currentSub();
  if (!sub) return;
  await post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe();
}

/* ---------------- Jump menu ---------------- */
// A row of buttons under the tabs, one for each section on the tab you are on.
// It stays at the top of the screen while you scroll; tapping one jumps to that section.
const motion = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');

function jumpHeading(title, short, count) {
  const h = el('h2', null, title);
  h.dataset.jump = short || title;
  if (count != null) h.dataset.count = String(count);
  h.tabIndex = -1;
  return h;
}

function buildJump() {
  const nav = $('#jump');
  const view = $(tab === 'bank' ? '#viewBank' : '#viewChores');
  const seen = {};
  const targets = me ? [...view.querySelectorAll('[data-jump]')].filter((t) => !t.closest('[hidden]')) : [];
  targets.forEach((t) => {
    if (t.id && !t.id.startsWith('j-')) return; // keep ids the page already uses, like choreForm
    const slug = 'j-' + t.dataset.jump.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    seen[slug] = (seen[slug] || 0) + 1;
    t.id = seen[slug] > 1 ? slug + '-' + seen[slug] : slug;
  });
  const key = tab + ':' + targets.map((t) => t.id + '=' + (t.dataset.count || '')).join(',');
  nav.hidden = !targets.length;
  if (nav.dataset.key === key) return; // same buttons as before (the list refreshes every 30 seconds)
  nav.dataset.key = key;
  nav.replaceChildren();
  targets.forEach((t) => {
    const b = el('button', null, t.dataset.jump);
    b.type = 'button';
    if (t.dataset.count) b.append(el('span', 'n', t.dataset.count));
    const id = t.id;
    b.addEventListener('click', () => {
      const target = document.getElementById(id);
      if (!target) return;
      target.scrollIntoView({ behavior: motion(), block: 'start' });
      if (target.tagName === 'H2') target.focus({ preventScroll: true });
    });
    nav.append(b);
  });
  nav.scrollLeft = 0;
}

function scrollToTop() { window.scrollTo({ top: 0, behavior: motion() }); }
$('#toTop').addEventListener('click', scrollToTop);
window.addEventListener('scroll', () => { $('#toTop').hidden = !me || window.scrollY < 600; }, { passive: true });

// Sections scroll to just under the bar, however tall it is on this phone.
const setNavHeight = () => document.documentElement.style.setProperty('--navh', $('#stick').offsetHeight + 'px');
if ('ResizeObserver' in window) new ResizeObserver(setNavHeight).observe($('#stick'));
else window.addEventListener('resize', setNavHeight);

/* ---------------- Login and wiring ---------------- */
$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#loginMsg').textContent = '';
  const r = await api('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: $('#name').value, pin: $('#pin').value }),
  });
  if (r.ok) { $('#pin').value = ''; start(); }
  else $('#loginMsg').textContent = r.status === 429 ? 'Too many tries. Wait 15 minutes and try again.' : 'Name or passcode is wrong.';
});
$('#picker').addEventListener('change', () => { showThemeFor($('#picker').value); loadBank(); });
$('#tabChores').addEventListener('click', () => (tab === 'chores' && window.scrollY > 0 ? scrollToTop() : setTab('chores')));
$('#tabBank').addEventListener('click', () => (tab === 'bank' && window.scrollY > 0 ? scrollToTop() : setTab('bank')));
$('#logout').addEventListener('click', async () => {
  // Stop sending this person's notifications to this phone, so the next person to sign in does not get them.
  try { const s = await currentSub(); if (s) { await post('/api/push/unsubscribe', { endpoint: s.endpoint }); await s.unsubscribe(); } } catch (e) { /* fine */ }
  await fetch('/api/logout', { method: 'POST' }); showLogin();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && me && tab === 'chores') loadChores(true); });

start();
