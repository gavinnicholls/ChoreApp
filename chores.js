'use strict';
// Chore list: stored in Postgres (Neon). Bank data is never stored here.
const express = require('express');
const { Pool } = require('pg');
const push = require('./push');

const LIMIT = Number(process.env.MAX_ACTIVE_CHORES) || 3;
const PENDING_LIMIT = Number(process.env.MAX_PENDING_REPORTS) || 5;
const TZ = process.env.TIMEZONE || 'America/Chicago';
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 20000, idleTimeoutMillis: 10000 })
  : null;
if (pool) pool.on('error', (e) => console.error('db idle error', e.message));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chores (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  assigned_to TEXT,
  due_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  claimed_by TEXT,
  claimed_at TIMESTAMPTZ,
  done_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  paid_at TIMESTAMPTZ,
  review_note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE chores ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'posted';
ALTER TABLE chores ADD COLUMN IF NOT EXISTS template_id INTEGER;
ALTER TABLE chores ADD COLUMN IF NOT EXISTS occurrence DATE;
ALTER TABLE chores ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS chores_one_per_day ON chores (template_id, occurrence) WHERE template_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS chore_templates (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  assigned_to TEXT,
  days INTEGER[] NOT NULL,
  post_time TIME NOT NULL,
  due_time TIME NOT NULL,
  active BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS charges (
  id SERIAL PRIMARY KEY,
  child TEXT NOT NULL,
  title TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  owed_to TEXT NOT NULL,
  settled_cents INTEGER NOT NULL DEFAULT 0 CHECK (settled_cents >= 0 AND settled_cents <= amount_cents),
  status TEXT NOT NULL DEFAULT 'owed',
  settled_how TEXT,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at TIMESTAMPTZ,
  hidden BOOLEAN NOT NULL DEFAULT false
);
ALTER TABLE charges ADD COLUMN IF NOT EXISTS clean_by TIMESTAMPTZ;
ALTER TABLE charges ADD COLUMN IF NOT EXISTS cleaned_at TIMESTAMPTZ;
ALTER TABLE chores ADD COLUMN IF NOT EXISTS part2_title TEXT;
ALTER TABLE chores ADD COLUMN IF NOT EXISTS part2_due_at TIMESTAMPTZ;
ALTER TABLE chores ADD COLUMN IF NOT EXISTS part1_done_at TIMESTAMPTZ;
ALTER TABLE chore_templates ADD COLUMN IF NOT EXISTS part2_title TEXT;
ALTER TABLE chore_templates ADD COLUMN IF NOT EXISTS part2_due_time TIME;
ALTER TABLE chore_templates ADD COLUMN IF NOT EXISTS part2_next_day BOOLEAN NOT NULL DEFAULT false;`;
// Two-part chores: a chore can have a second part with its own due time, for example
// "Take the trash out" tonight and "Bring the can back" tomorrow. The child checks off part 1
// (part1_done_at is set and the chore stays 'claimed'), then part 2, which sends it to 'done'
// for a parent to approve. It is approved and paid once, as a whole, so it pays only after both.
// due_at is part 1's due time. A chore with no part2_title is an ordinary one-part chore.
let ready = null;
const init = () => (ready ||= pool.query(SCHEMA).catch((e) => { ready = null; throw e; }));

const hhmm = (t) => String(t).slice(0, 5);
const map = (r) => ({
  id: r.id, title: r.title, details: r.details, amountCents: r.amount_cents,
  assignedTo: r.assigned_to, dueAt: r.due_at, status: r.status,
  claimedBy: r.claimed_by, doneAt: r.done_at, reviewNote: r.review_note,
  kind: r.kind, repeats: r.template_id != null,
  part2: r.part2_title ? { title: r.part2_title, dueAt: r.part2_due_at } : null,
  part1DoneAt: r.part1_done_at || null,
});
// A cleanup charge: a child pays a parent for a mess that parent cleaned up.
// status: pending (cleanup timer running: the child can clean up to cancel it),
//   cleaning (the child says it is cleaned up, waiting for a parent to check),
//   owed (some or all still to pay), settled, cancelled (dropped by a parent, or cleaned up in time).
// settled_how: pay (taken out of chore pay), direct (paid some other way), cleaned (cleaned up in time).
const mapCharge = (r) => ({
  id: r.id, child: r.child, title: r.title, details: r.details, amountCents: r.amount_cents,
  owedTo: r.owed_to, settledCents: r.settled_cents, leftCents: r.amount_cents - r.settled_cents,
  status: r.status, settledHow: r.settled_how, createdBy: r.created_by, createdAt: r.created_at, settledAt: r.settled_at,
  cleanBy: r.clean_by, cleanedAt: r.cleaned_at,
});
const OPEN_CHARGE = "status IN ('pending','cleaning','owed')";
const mapTemplate = (r) => ({
  id: r.id, title: r.title, details: r.details, amountCents: r.amount_cents,
  assignedTo: r.assigned_to, days: r.days, postTime: hhmm(r.post_time), dueTime: hhmm(r.due_time), active: r.active,
  part2: r.part2_title ? { title: r.part2_title, dueTime: hhmm(r.part2_due_time), nextDay: !!r.part2_next_day } : null,
});
// Read the optional second part of a chore from the form. Returns null for no second part.
// One-time chores send { title, dueAt }; repeating chores send { title, dueTime, nextDay }.
const readPart2 = (p, repeating) => {
  if (!p || typeof p !== 'object') return { none: true };
  const title = String(p.title || '').trim();
  if (!title || title.length > 80) return { error: 'Give the second part a name (80 characters max).' };
  if (repeating) {
    const dueTime = String(p.dueTime || '');
    if (!TIME.test(dueTime)) return { error: 'Pick a due time for the second part.' };
    return { title, dueTime, nextDay: p.nextDay === true };
  }
  const dueAt = new Date(p.dueAt);
  if (isNaN(dueAt)) return { error: 'Pick a due date and time for the second part.' };
  return { title, dueAt };
};
const bad = (res, message) => res.status(400).json({ error: 'bad', message });
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
const idOf = (req) => { const n = Number(req.params.id); return Number.isInteger(n) && n > 0 ? n : 0; };
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { console.error('chores', e.message); res.status(500).json({ error: 'server' }); }
};
const needParent = (req, res, next) => (req.user.role === 'parent' ? next() : res.status(403).json({ error: 'forbidden' }));
const needChild = (req, res, next) => (req.user.role === 'child' ? next() : res.status(403).json({ error: 'forbidden' }));
const parseCharge = (v) => {
  const c = parseCents(v);
  return c && c > 0 ? c : null;
};
const parseCents = (v) => {
  const s = String(v ?? '').trim();
  const c = s === '' ? NaN : Math.round(Number(s) * 100);
  return Number.isFinite(c) && c >= 0 && c <= 50000 ? c : null;
};
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// Post today's copy of each repeating chore. Safe to run any time and from several
// requests at once: the unique index means a day can only ever get one copy.
const GENERATE = `
INSERT INTO chores (title, details, amount_cents, assigned_to, due_at, created_by, template_id, occurrence, part2_title, part2_due_at)
SELECT t.title, t.details, t.amount_cents, t.assigned_to,
       ((l.d + t.due_time) AT TIME ZONE $1), t.created_by, t.id, l.d,
       t.part2_title,
       CASE WHEN t.part2_title IS NOT NULL THEN (((l.d + CASE WHEN t.part2_next_day THEN 1 ELSE 0 END) + t.part2_due_time) AT TIME ZONE $1) END
FROM chore_templates t
CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE $1)::date AS d, (now() AT TIME ZONE $1)::time AS tm) l
WHERE t.active
  AND EXTRACT(DOW FROM l.d)::int = ANY(t.days)
  AND l.tm >= t.post_time
  AND ((l.d + t.due_time) AT TIME ZONE $1) > now()
ON CONFLICT (template_id, occurrence) WHERE template_id IS NOT NULL DO NOTHING`;

module.exports = function mount(app, { auth, loadUsers }) {
  const r = express.Router();
  r.use((req, res, next) => (pool ? next() : res.status(503).json({ error: 'nodb' })));
  r.use(auth);
  r.use((req, res, next) => (req.method === 'POST' && !req.is('json') ? res.status(415).json({ error: 'type' }) : next()));
  r.use(async (req, res, next) => {
    try { await init(); next(); } catch (e) { console.error('db init', e.message); res.status(503).json({ error: 'db' }); }
  });

  const parentNames = () => loadUsers().filter((u) => u.role === 'parent').map((u) => u.name);
  const usd = (c) => '$' + (c / 100).toFixed(2);
  const kidNames = () => loadUsers().filter((u) => u.role === 'child').map((u) => u.name);

  // List. Repeating chores are posted and old open chores expire here, whenever anyone asks.
  r.get('/', wrap(async (req, res) => {
    await pool.query(GENERATE, [TZ]);
    await pool.query("UPDATE chores SET status='expired' WHERE status='open' AND due_at <= now()");
    // Removed chores are only hidden at first, so a repeating chore is not posted again the same day.
    await pool.query("DELETE FROM chores WHERE hidden AND due_at < now() - interval '2 days'");
    const q = req.user.role === 'parent'
      ? pool.query(`SELECT * FROM chores WHERE NOT hidden AND (status IN ('open','claimed','done','approved')
          OR due_at > now() - interval '30 days') ORDER BY due_at LIMIT 300`)
      : pool.query(`SELECT * FROM chores WHERE NOT hidden AND ((status='open' AND kind='posted' AND (assigned_to IS NULL OR assigned_to=$1))
          OR (claimed_by=$1 AND (status IN ('claimed','done','approved') OR due_at > now() - interval '30 days')))
          ORDER BY due_at LIMIT 300`, [req.user.name]);
    // A cleanup timer that ran out turns into a charge the child owes. Like expiring chores, this
    // happens whenever anyone opens the app (there is no timer on the server).
    await pool.query("UPDATE charges SET status='owed' WHERE status='pending' AND clean_by <= now()");
    const cq = req.user.role === 'parent'
      ? pool.query(`SELECT * FROM charges WHERE NOT hidden AND (${OPEN_CHARGE} OR created_at > now() - interval '30 days')
          ORDER BY created_at, id LIMIT 300`)
      : pool.query(`SELECT * FROM charges WHERE NOT hidden AND child=$1 AND (${OPEN_CHARGE} OR created_at > now() - interval '30 days')
          ORDER BY created_at, id LIMIT 300`, [req.user.name]);
    const [cr, ch] = await Promise.all([q, cq]);
    res.json({ chores: cr.rows.map(map), charges: ch.rows.map(mapCharge), limit: LIMIT });
  }));

  // ---- Repeating chores (parents) ----
  r.get('/recurring', needParent, wrap(async (req, res) => {
    const x = await pool.query('SELECT * FROM chore_templates ORDER BY id');
    res.json({ recurring: x.rows.map(mapTemplate), timezone: TZ });
  }));

  // Read and check a repeating chore from the form. Used when adding one and when editing one.
  const readTemplate = (b) => {
    const title = String(b.title || '').trim();
    const details = String(b.details || '').trim();
    const cents = parseCents(b.amount);
    const each = b.eachChild === true;
    const to = !each && b.assignedTo ? String(b.assignedTo) : null;
    const days = Array.isArray(b.days) ? [...new Set(b.days.map(Number))].filter((n) => Number.isInteger(n) && n >= 0 && n <= 6).sort() : [];
    const post = String(b.postTime || ''), due = String(b.dueTime || '');
    if (!title || title.length > 80) return { error: 'Give the chore a name (80 characters max).' };
    if (details.length > 1500) return { error: 'Instructions are too long (1500 characters max).' };
    if (cents === null) return { error: 'Pay must be between $0 and $500.' };
    if (to && !kidNames().includes(to)) return { error: 'That child does not exist.' };
    if (!days.length) return { error: 'Pick at least one day.' };
    if (!TIME.test(post) || !TIME.test(due)) return { error: 'Pick a post time and a due time.' };
    if (due <= post) return { error: 'The due time must be later than the post time, on the same day.' };
    const p2 = readPart2(b.part2, true);
    if (p2.error) return { error: p2.error };
    const part2 = p2.none ? null : p2;
    if (part2 && !part2.nextDay && part2.dueTime <= due) return { error: 'The second part must be due after the first part. Pick a later time, or the next day.' };
    return { title, details, cents, to, each, days, post, due, part2 };
  };
  const p2Params = (v) => [v.part2 ? v.part2.title : null, v.part2 ? v.part2.dueTime : null, !!(v.part2 && v.part2.nextDay)];

  // With eachChild, every child gets their own repeating chore (same name, days and pay), so each
  // one takes, finishes and is paid for their own copy. Each copy can be edited or paused on its own.
  r.post('/recurring', needParent, wrap(async (req, res) => {
    const v = readTemplate(req.body || {});
    if (v.error) return bad(res, v.error);
    const kids = v.each ? kidNames() : [v.to];
    if (!kids.length) return bad(res, 'There are no children to give it to.');
    const x = await pool.query(
      `INSERT INTO chore_templates (title, details, amount_cents, assigned_to, days, post_time, due_time, created_by,
         part2_title, part2_due_time, part2_next_day)
       SELECT $1,$2,$3,k,$5,$6,$7,$8,$9,$10,$11 FROM unnest($4::text[]) WITH ORDINALITY AS u(k, n) ORDER BY n RETURNING *`,
      [v.title, v.details, v.cents, kids, v.days, v.post, v.due, req.user.name, ...p2Params(v)]);
    await pool.query(GENERATE, [TZ]);
    res.json({ recurring: mapTemplate(x.rows[0]), all: x.rows.map(mapTemplate) });
  }));

  // Edit a repeating chore. Future copies use the new details. Today's copy changes too,
  // but only while nobody has taken it, so a child's chore never changes under them.
  r.post('/recurring/:id/edit', needParent, wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: 'nochore' });
    const v = readTemplate(req.body || {});
    if (v.error) return bad(res, v.error);
    const x = await pool.query(
      `UPDATE chore_templates SET title=$2, details=$3, amount_cents=$4, assigned_to=$5, days=$6, post_time=$7, due_time=$8,
         part2_title=$9, part2_due_time=$10, part2_next_day=$11
       WHERE id=$1 RETURNING *`,
      [id, v.title, v.details, v.cents, v.to, v.days, v.post, v.due, ...p2Params(v)]);
    if (!x.rowCount) return res.status(404).json({ error: 'nochore' });
    await pool.query(
      `UPDATE chores SET title=$2, details=$3, amount_cents=$4, assigned_to=$5,
         due_at = ((occurrence + $6::time) AT TIME ZONE $7),
         part2_title = $8,
         part2_due_at = CASE WHEN $8::text IS NOT NULL
           THEN (((occurrence + CASE WHEN $10::boolean THEN 1 ELSE 0 END) + $9::time) AT TIME ZONE $7) END
       WHERE template_id=$1 AND status='open' AND NOT hidden`,
      [id, v.title, v.details, v.cents, v.to, v.due, TZ, ...p2Params(v)]);
    if (x.rows[0].active) await pool.query(GENERATE, [TZ]);
    res.json({ recurring: mapTemplate(x.rows[0]) });
  }));

  r.post('/recurring/:id/pause', needParent, wrap(async (req, res) => {
    const id = idOf(req);
    const active = req.body && req.body.active === true;
    const x = id && await pool.query('UPDATE chore_templates SET active=$2 WHERE id=$1 RETURNING *', [id, active]);
    if (!x || !x.rowCount) return res.status(404).json({ error: 'nochore' });
    if (active) await pool.query(GENERATE, [TZ]);
    res.json({ recurring: mapTemplate(x.rows[0]) });
  }));

  r.post('/recurring/:id/delete', needParent, wrap(async (req, res) => {
    const id = idOf(req);
    const x = id && await pool.query('DELETE FROM chore_templates WHERE id=$1 RETURNING id', [id]);
    if (!x || !x.rowCount) return res.status(404).json({ error: 'nochore' });
    await pool.query("UPDATE chores SET status='cancelled' WHERE template_id=$1 AND status='open'", [id]);
    res.json({ ok: true });
  }));

  // ---- One-time chore (parents) ----
  r.post('/', needParent, wrap(async (req, res) => {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const details = String(b.details || '').trim();
    const cents = parseCents(b.amount);
    const due = new Date(b.dueAt);
    const each = b.eachChild === true;
    const to = !each && b.assignedTo ? String(b.assignedTo) : null;
    if (!title || title.length > 80) return bad(res, 'Give the chore a name (80 characters max).');
    if (details.length > 1500) return bad(res, 'Instructions are too long (1500 characters max).');
    if (cents === null) return bad(res, 'Pay must be between $0 and $500.');
    if (!(due > new Date())) return bad(res, 'Pick a due time in the future.');
    if (each && !kidNames().length) return bad(res, 'There are no children to give it to.');
    if (to && !kidNames().includes(to)) return bad(res, 'That child does not exist.');
    const p2 = readPart2(b.part2, false);
    if (p2.error) return bad(res, p2.error);
    const part2 = p2.none ? null : p2;
    if (part2 && !(part2.dueAt > due)) return bad(res, 'The second part must be due after the first part.');
    // With eachChild, every child gets their own copy (same name, due time and full pay), so each one
    // takes, finishes and is paid for their own copy. Otherwise one chore, for one child or either.
    const kids = each ? kidNames() : [to];
    const x = await pool.query(
      `INSERT INTO chores (title, details, amount_cents, assigned_to, due_at, created_by, part2_title, part2_due_at)
       SELECT $1,$2,$3,k,$5,$6,$7,$8 FROM unnest($4::text[]) WITH ORDINALITY AS u(k, n) ORDER BY n RETURNING *`,
      [title, details, cents, kids, due.toISOString(), req.user.name, part2 ? part2.title : null, part2 ? part2.dueAt.toISOString() : null]);
    const body = title + (part2 ? ', then ' + part2.title : '') + ' - ' + usd(cents);
    for (const c of x.rows) push.notify(c.assigned_to ? [c.assigned_to] : kidNames(), { title: 'New chore', body, tag: 'new' + c.id });
    res.json({ chore: map(x.rows[0]), chores: x.rows.map(map) });
  }));

  // ---- Child reports something they did on their own. The parent sets the pay. ----
  r.post('/self', needChild, wrap(async (req, res) => {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const details = String(b.details || '').trim();
    if (!title || title.length > 80) return bad(res, 'Say what you did (80 characters max).');
    if (details.length > 1500) return bad(res, 'That is too long (1500 characters max).');
    const x = await pool.query(
      `INSERT INTO chores (title, details, amount_cents, assigned_to, due_at, status, claimed_by, done_at, created_by, kind)
       SELECT $1,$2,0,$3,now(),'done',$3,now(),$3,'self'
       WHERE (SELECT count(*) FROM chores WHERE kind='self' AND status='done' AND claimed_by=$3) < $4
       RETURNING *`,
      [title, details, req.user.name, PENDING_LIMIT]);
    if (!x.rowCount) return res.status(409).json({ error: 'pending', limit: PENDING_LIMIT });
    push.notify(parentNames(), { title: 'Check this chore', body: cap(req.user.name) + ' reported: ' + title, tag: 'review' + x.rows[0].id });
    res.json({ chore: map(x.rows[0]) });
  }));

  // Mark several approved chores paid at once (parents). The app sends the ids it showed, so a chore
  // approved a moment ago and not yet seen is never paid by accident.
  // If the app also sends the child's cleanup charges it showed (chargeIds), the pay goes to those
  // first, oldest first, and the parent only sends the child what is left. A charge bigger than the
  // pay stays owed for the rest, so the child's chore balance stays below zero until they earn it back.
  r.post('/pay-all', needParent, wrap(async (req, res) => {
    const b = req.body || {};
    const child = String(b.child || '');
    const nums = (a) => (Array.isArray(a) ? a.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 300) : []);
    const ids = nums(b.ids), chargeIds = nums(b.chargeIds);
    if (!child || !ids.length) return bad(res, 'Nothing to pay.');
    const db = await pool.connect();
    let totalCents = 0, appliedCents = 0, paid = 0;
    const applied = {};
    try {
      await db.query('BEGIN');
      const x = await db.query(
        `UPDATE chores SET status='paid', paid_at=now()
         WHERE id = ANY($2::int[]) AND claimed_by=$1 AND status='approved' RETURNING amount_cents`, [child, ids]);
      paid = x.rowCount;
      totalCents = x.rows.reduce((s, c) => s + (c.amount_cents || 0), 0);
      if (chargeIds.length && totalCents > 0) {
        const owed = await db.query(
          `SELECT id, amount_cents, settled_cents, owed_to FROM charges
           WHERE id = ANY($2::int[]) AND child=$1 AND status='owed' AND NOT hidden
           ORDER BY created_at, id FOR UPDATE`, [child, chargeIds]);
        let left = totalCents;
        for (const c of owed.rows) {
          if (!left) break;
          const take = Math.min(left, c.amount_cents - c.settled_cents);
          if (take <= 0) continue;
          left -= take;
          applied[c.owed_to] = (applied[c.owed_to] || 0) + take;
          await db.query(
            `UPDATE charges SET settled_cents = settled_cents + $2,
               status = CASE WHEN settled_cents + $2 >= amount_cents THEN 'settled' ELSE status END,
               settled_how = CASE WHEN settled_cents + $2 >= amount_cents THEN 'pay' ELSE settled_how END,
               settled_at = CASE WHEN settled_cents + $2 >= amount_cents THEN now() ELSE settled_at END
             WHERE id=$1`, [c.id, take]);
        }
        appliedCents = totalCents - left;
      }
      await db.query('COMMIT');
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { db.release(); }
    const sendCents = totalCents - appliedCents;
    if (paid) {
      const what = usd(totalCents) + ' for ' + paid + (paid === 1 ? ' chore' : ' chores');
      push.notify([child], { title: 'You got paid', body: appliedCents ? what + ', ' + usd(appliedCents) + ' went to what you owe' : what, tag: 'paid' });
    }
    res.json({ paid, totalCents, appliedCents, sendCents, applied });
  }));

  // ---- Cleanup charges (parents) ----
  // When a parent has to clean up a child's mess, the child pays that parent. The charge comes
  // out of the child's next chore pay (see pay-all), or a parent marks it paid another way, or drops it.
  // With a cleanup timer (cleanMinutes), the child first gets a chance to clean it up themselves:
  // if a parent confirms it is cleaned up, the charge is removed; if time runs out, it is owed.
  const clock = (d) => new Date(d).toLocaleTimeString('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' });
  r.post('/charges', needParent, wrap(async (req, res) => {
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const details = String(b.details || '').trim();
    const cents = parseCharge(b.amount);
    const child = String(b.child || '');
    const to = String(b.owedTo || '');
    if (!title || title.length > 80) return bad(res, 'Say what was cleaned up (80 characters max).');
    if (details.length > 1500) return bad(res, 'The note is too long (1500 characters max).');
    if (cents === null) return bad(res, 'The charge must be between $0.01 and $500.');
    if (!kidNames().includes(child)) return bad(res, 'Pick which child pays.');
    if (!parentNames().includes(to)) return bad(res, 'Pick which parent gets paid.');
    const mins = Number(b.cleanMinutes || 0);
    if (!Number.isInteger(mins) || mins < 0 || mins > 1440 || (mins > 0 && mins < 5)) return bad(res, 'Pick a cleanup time between 5 minutes and 24 hours, or no timer.');
    const x = await pool.query(
      `INSERT INTO charges (child, title, details, amount_cents, owed_to, created_by, status, clean_by)
       VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $7::int > 0 THEN 'pending' ELSE 'owed' END,
               CASE WHEN $7::int > 0 THEN now() + make_interval(mins => $7::int) END) RETURNING *`,
      [child, title, details, cents, to, req.user.name, mins]);
    const g = x.rows[0];
    push.notify([child], g.status === 'pending'
      ? { title: 'Clean it up by ' + clock(g.clean_by), body: title + ' - or you pay ' + cap(to) + ' ' + usd(cents), tag: 'charge' + g.id }
      : { title: 'You owe ' + cap(to), body: title + ' - ' + usd(cents), tag: 'charge' + g.id });
    res.json({ charge: mapCharge(x.rows[0]) });
  }));

  // Edit a charge that is not finished yet (on its timer, waiting for a cleanup check, or owed).
  // Who pays and who gets paid can only change while nothing has been paid toward it.
  // The amount can't go below what was already paid; if it equals it, the charge is paid off.
  // cleanMinutes (optional): a number of minutes restarts the cleanup timer from now (0 removes it,
  // so the charge is owed); leave it out to keep the timer as it is.
  r.post('/charges/:id/edit', needParent, wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: 'nocharge' });
    const cur = (await pool.query(`SELECT * FROM charges WHERE id=$1 AND NOT hidden`, [id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'nocharge' });
    if (!['pending', 'cleaning', 'owed'].includes(cur.status)) return res.status(409).json({ error: 'locked' });
    const b = req.body || {};
    const title = String(b.title || '').trim();
    const details = String(b.details || '').trim();
    const cents = parseCharge(b.amount);
    if (!title || title.length > 80) return bad(res, 'Say what was cleaned up (80 characters max).');
    if (details.length > 1500) return bad(res, 'The note is too long (1500 characters max).');
    if (cents === null) return bad(res, 'The charge must be between $0.01 and $500.');
    if (cents < cur.settled_cents) return bad(res, usd(cur.settled_cents) + ' was already paid toward this, so it can\'t be less than that.');
    let child = cur.child, to = cur.owed_to;
    if (!cur.settled_cents) {
      child = String(b.child || cur.child);
      to = String(b.owedTo || cur.owed_to);
      if (!kidNames().includes(child)) return bad(res, 'Pick which child pays.');
      if (!parentNames().includes(to)) return bad(res, 'Pick which parent gets paid.');
    }
    let status = cur.status, cleanBy = cur.clean_by;
    const hasTimer = b.cleanMinutes !== undefined && b.cleanMinutes !== null && b.cleanMinutes !== '';
    if (hasTimer) {
      const mins = Number(b.cleanMinutes);
      if (!Number.isInteger(mins) || mins < 0 || mins > 1440 || (mins > 0 && mins < 5)) return bad(res, 'Pick a cleanup time between 5 minutes and 24 hours, or no timer.');
      if (mins > 0 && cur.settled_cents) return bad(res, 'Part of this is already paid, so it can\'t go back on a timer.');
      if (mins > 0) { status = 'pending'; cleanBy = new Date(Date.now() + mins * 60e3); }
      else { status = 'owed'; cleanBy = null; }
    }
    const paidOff = cents === cur.settled_cents;
    const x = await pool.query(
      `UPDATE charges SET title=$2, details=$3, amount_cents=$4, child=$5, owed_to=$6,
         status = CASE WHEN $9 THEN 'settled' ELSE $7 END,
         clean_by = $8,
         cleaned_at = CASE WHEN $7 = 'cleaning' THEN cleaned_at ELSE NULL END,
         settled_how = CASE WHEN $9 THEN 'pay' ELSE settled_how END,
         settled_at = CASE WHEN $9 THEN now() ELSE settled_at END
       WHERE id=$1 AND status=$10 AND settled_cents=$11 AND NOT hidden RETURNING *`,
      [id, title, details, cents, child, to, status, cleanBy, paidOff, cur.status, cur.settled_cents]);
    if (!x.rowCount) return res.status(409).json({ error: 'state' });
    const g = x.rows[0];
    if (g.child !== cur.child) {
      push.notify([cur.child], { title: 'Charge removed', body: cur.title + ' - you do not owe this anymore', tag: 'charge' + id });
      push.notify([g.child], { title: 'You owe ' + cap(g.owed_to), body: g.title + ' - ' + usd(g.amount_cents), tag: 'charge' + id });
    } else {
      const changed = g.title !== cur.title || g.details !== cur.details || g.amount_cents !== cur.amount_cents || g.owed_to !== cur.owed_to
        || g.status !== cur.status || String(g.clean_by) !== String(cur.clean_by);
      if (changed) push.notify([g.child], g.status === 'pending'
        ? { title: 'Charge changed: clean it up by ' + clock(g.clean_by), body: g.title + ' - or you pay ' + cap(g.owed_to) + ' ' + usd(g.amount_cents - g.settled_cents), tag: 'charge' + id }
        : { title: 'Charge changed', body: g.title + ' - ' + usd(g.amount_cents - g.settled_cents) + (g.status === 'settled' ? ', paid off' : ' to ' + cap(g.owed_to)), tag: 'charge' + id });
    }
    res.json({ charge: mapCharge(g) });
  }));

  const chargeAct = (name, sql, after) =>
    r.post(`/charges/:id/${name}`, needParent, wrap(async (req, res) => {
      const id = idOf(req);
      if (!id) return res.status(404).json({ error: 'nocharge' });
      const x = await pool.query(sql, [id]);
      if (!x.rowCount) return res.status(409).json({ error: 'state' });
      if (after) after(x.rows[0]);
      res.json({ charge: mapCharge(x.rows[0]) });
    }));
  // The child paid it off some other way, for example by sending it from their own account.
  chargeAct('direct',
    `UPDATE charges SET status='settled', settled_how='direct', settled_cents=amount_cents, settled_at=now()
     WHERE id=$1 AND ${OPEN_CHARGE} AND NOT hidden RETURNING *`,
    (c) => push.notify([c.child], { title: 'Paid off', body: c.title + ' - you do not owe ' + cap(c.owed_to) + ' for this anymore', tag: 'charge' + c.id }));
  // A parent drops the charge. Whatever was already taken out of pay stays taken.
  chargeAct('cancel',
    `UPDATE charges SET status='cancelled', settled_at=now() WHERE id=$1 AND ${OPEN_CHARGE} AND NOT hidden RETURNING *`,
    (c) => push.notify([c.child], { title: 'Charge dropped', body: c.title + ' - you do not owe this anymore', tag: 'charge' + c.id }));
  // A parent checked and it is cleaned up (whether or not the child tapped), so the charge is removed.
  chargeAct('clean-ok',
    `UPDATE charges SET status='cancelled', settled_how='cleaned', settled_at=now()
     WHERE id=$1 AND status IN ('pending','cleaning') AND NOT hidden RETURNING *`,
    (c) => push.notify([c.child], { title: 'Charge removed', body: c.title + ' - thanks for cleaning up', tag: 'charge' + c.id }));
  // Not cleaned up yet: back to the timer, or owed if the time is up.
  chargeAct('clean-no',
    `UPDATE charges SET status = CASE WHEN clean_by > now() THEN 'pending' ELSE 'owed' END, cleaned_at=NULL
     WHERE id=$1 AND status='cleaning' AND NOT hidden RETURNING *`,
    (c) => push.notify([c.child], c.status === 'pending'
      ? { title: 'Not cleaned up yet', body: c.title + ' - finish by ' + clock(c.clean_by), tag: 'charge' + c.id }
      : { title: 'You owe ' + cap(c.owed_to), body: c.title + ' was not cleaned up in time - ' + usd(c.amount_cents - c.settled_cents), tag: 'charge' + c.id }));
  // The child says they cleaned it up, before the timer ran out. A parent then checks.
  r.post('/charges/:id/cleaned', needChild, wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: 'nocharge' });
    const x = await pool.query(
      `UPDATE charges SET status='cleaning', cleaned_at=now()
       WHERE id=$1 AND child=$2 AND status='pending' AND clean_by > now() AND NOT hidden RETURNING *`, [id, req.user.name]);
    if (!x.rowCount) return res.status(409).json({ error: 'state' });
    push.notify(parentNames(), { title: 'Check this cleanup', body: cap(req.user.name) + ' cleaned up: ' + x.rows[0].title, tag: 'charge' + id });
    res.json({ charge: mapCharge(x.rows[0]) });
  }));
  chargeAct('delete',
    `UPDATE charges SET hidden=true WHERE id=$1 AND NOT hidden AND status IN ('settled','cancelled') RETURNING *`);

  // Clear every finished chore from the list at once (parents). Open, taken and unpaid ones are never touched.
  r.post('/clear-finished', needParent, wrap(async (req, res) => {
    const x = await pool.query(
      "UPDATE chores SET hidden=true WHERE NOT hidden AND status IN ('paid','expired','cancelled','declined')");
    const y = await pool.query("UPDATE charges SET hidden=true WHERE NOT hidden AND status IN ('settled','cancelled')");
    res.json({ cleared: x.rowCount + y.rowCount });
  }));

  // ---- Edit a chore after posting it (parents) ----
  // Works until the chore is paid. Who it is for can only change while nobody has taken it.
  // A chore a child reported on their own keeps its report time, and its pay is set when it is approved.
  r.post('/:id/edit', needParent, wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: 'nochore' });
    const cur = (await pool.query('SELECT * FROM chores WHERE id=$1 AND NOT hidden', [id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'nochore' });
    if (!['open', 'claimed', 'done', 'approved'].includes(cur.status)) return res.status(409).json({ error: 'locked' });
    const b = req.body || {};
    const self = cur.kind === 'self';
    const title = String(b.title || '').trim();
    const details = String(b.details || '').trim();
    if (!title || title.length > 80) return bad(res, 'Give the chore a name (80 characters max).');
    if (details.length > 1500) return bad(res, 'Instructions are too long (1500 characters max).');
    let cents = cur.amount_cents;
    if (!(self && cur.status === 'done')) {
      cents = parseCents(b.amount);
      if (cents === null) return bad(res, 'Pay must be between $0 and $500.');
    }
    let to = cur.assigned_to, due = new Date(cur.due_at);
    if (!self) {
      if (cur.status === 'open') {
        to = b.assignedTo ? String(b.assignedTo) : null;
        if (to && !kidNames().includes(to)) return bad(res, 'That child does not exist.');
      }
      due = new Date(b.dueAt);
      if (isNaN(due)) return bad(res, 'Pick a due date and time.');
      if (cur.status === 'open' && !(due > new Date())) return bad(res, 'Pick a due time in the future.');
    }
    // Second part. It can be added or removed while the chore is open, or taken with part 1 not done yet.
    // After that, an existing second part can only be renamed or moved, and a chore without one stays without.
    let p2Title = cur.part2_title, p2Due = cur.part2_due_at ? new Date(cur.part2_due_at) : null;
    if (!self) {
      const free = cur.status === 'open' || (cur.status === 'claimed' && !cur.part1_done_at);
      const p2 = readPart2(b.part2, false);
      if (p2.error) return bad(res, p2.error);
      if (p2.none) {
        if (cur.part2_title && !free) return bad(res, 'Part 1 is already done, so the second part can\'t be removed. Use Mark done instead.');
        if (free) { p2Title = null; p2Due = null; }
      } else if (cur.part2_title || free) {
        if (!(p2.dueAt > due)) return bad(res, 'The second part must be due after the first part.');
        p2Title = p2.title; p2Due = p2.dueAt;
      }
    }
    // The status must still be the one checked above, so an edit never races a child or another parent.
    // An approved chore edited down to $0 is closed with no payment, the same as approving at $0.
    const x = await pool.query(
      `UPDATE chores SET title=$2, details=$3, amount_cents=$4, assigned_to=$5, due_at=$6,
         part2_title=$9, part2_due_at=$10,
         status = CASE WHEN status='approved' AND $4 = 0 THEN 'paid' ELSE status END,
         paid_at = CASE WHEN status='approved' AND $4 = 0 THEN now() ELSE paid_at END
       WHERE id=$1 AND status=$7 AND (part1_done_at IS NULL) = $8 AND NOT hidden RETURNING *`,
      [id, title, details, cents, to, due.toISOString(), cur.status, cur.part1_done_at == null, p2Title, p2Due ? p2Due.toISOString() : null]);
    if (!x.rowCount) return res.status(409).json({ error: 'state' });
    const c = x.rows[0];
    const t = (d) => (d ? new Date(d).getTime() : null);
    const changed = c.title !== cur.title || c.details !== cur.details || c.amount_cents !== cur.amount_cents
      || t(c.due_at) !== t(cur.due_at) || c.part2_title !== cur.part2_title || t(c.part2_due_at) !== t(cur.part2_due_at);
    if (c.claimed_by && changed) push.notify([c.claimed_by], { title: 'Chore changed', body: c.title + ' - ' + usd(c.amount_cents), tag: 'edit' + c.id });
    res.json({ chore: map(c) });
  }));

  // ---- Parent marks a chore done for a child and approves it in one step ----
  // The child does not have to take it or tap anything. It is not paid: that stays a separate step.
  // Works on open, taken, waiting and expired chores. The parent picks the child, which can be a
  // different child from the one who took it.
  r.post('/:id/complete', needParent, wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: 'nochore' });
    const child = String((req.body || {}).child || '');
    if (!kidNames().includes(child)) return bad(res, 'Pick which child did it.');
    const x = await pool.query(
      `UPDATE chores SET
         claimed_at = CASE WHEN claimed_by=$2 AND claimed_at IS NOT NULL THEN claimed_at ELSE now() END,
         done_at = CASE WHEN claimed_by=$2 AND done_at IS NOT NULL THEN done_at ELSE now() END,
         part1_done_at = CASE WHEN part2_title IS NULL THEN part1_done_at
           WHEN claimed_by=$2 AND part1_done_at IS NOT NULL THEN part1_done_at ELSE now() END,
         claimed_by = $2,
         review_note = '',
         approved_at = now(),
         status = CASE WHEN amount_cents = 0 THEN 'paid' ELSE 'approved' END,
         paid_at = CASE WHEN amount_cents = 0 THEN now() ELSE NULL END
       WHERE id=$1 AND kind='posted' AND NOT hidden AND status IN ('open','claimed','done','expired') RETURNING *`,
      [id, child]);
    if (!x.rowCount) return res.status(409).json({ error: 'state' });
    const a = x.rows[0];
    push.notify([child], a.status === 'paid'
      ? { title: 'Marked done', body: a.title + ' - thanks for the help', tag: 'ok' + a.id }
      : { title: 'Marked done', body: a.title + ' - ' + usd(a.amount_cents) + ' is on the way', tag: 'ok' + a.id });
    res.json({ chore: map(a) });
  }));

  // ---- Claim: one statement decides the winner, so two kids cannot both get it. ----
  r.post('/:id/claim', needChild, wrap(async (req, res) => {
    const id = idOf(req), me = req.user.name;
    if (!id) return res.status(404).json({ error: 'nochore' });
    const x = await pool.query(
      `UPDATE chores SET status='claimed', claimed_by=$2, claimed_at=now(), review_note=''
       WHERE id=$1 AND kind='posted' AND status='open' AND due_at > now() AND (assigned_to IS NULL OR assigned_to=$2)
         AND (SELECT count(*) FROM chores WHERE claimed_by=$2 AND status='claimed' AND part1_done_at IS NULL) < $3
       RETURNING *`, [id, me, LIMIT]);
    if (x.rowCount) return res.json({ chore: map(x.rows[0]) });
    const c = (await pool.query('SELECT status, assigned_to, due_at FROM chores WHERE id=$1 AND kind=\'posted\'', [id])).rows[0];
    if (!c) return res.status(404).json({ error: 'nochore' });
    const why = c.status !== 'open' ? 'taken'
      : c.assigned_to && c.assigned_to !== me ? 'forbidden'
      : new Date(c.due_at) <= new Date() ? 'expired' : 'limit';
    res.status(409).json({ error: why, limit: LIMIT });
  }));

  // Approve. For a self-reported chore the parent must enter the pay; $0 closes it with no payment.
  r.post('/:id/approve', needParent, wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: 'nochore' });
    const cur = (await pool.query("SELECT kind FROM chores WHERE id=$1 AND status='done'", [id])).rows[0];
    if (!cur) return res.status(409).json({ error: 'state' });
    let cents = null;
    if (cur.kind === 'self') {
      cents = parseCents((req.body || {}).amount);
      if (cents === null) return bad(res, 'Enter the pay for this one, from $0 to $500.');
    }
    const x = await pool.query(
      `UPDATE chores SET
         amount_cents = COALESCE($2, amount_cents),
         status = CASE WHEN COALESCE($2, amount_cents) = 0 THEN 'paid' ELSE 'approved' END,
         approved_at = now(),
         paid_at = CASE WHEN COALESCE($2, amount_cents) = 0 THEN now() ELSE NULL END
       WHERE id=$1 AND status='done' RETURNING *`, [id, cents]);
    if (!x.rowCount) return res.status(409).json({ error: 'state' });
    const a = x.rows[0];
    push.notify([a.claimed_by], a.status === 'paid'
      ? { title: 'Approved', body: a.title + ' - thanks for the help', tag: 'ok' + a.id }
      : { title: 'Approved', body: a.title + ' - ' + usd(a.amount_cents) + ' is on the way', tag: 'ok' + a.id });
    res.json({ chore: map(a) });
  }));

  const act = (name, guard, sql, params, after) =>
    r.post(`/:id/${name}`, guard, wrap(async (req, res) => {
      const id = idOf(req);
      if (!id) return res.status(404).json({ error: 'nochore' });
      const x = await pool.query(sql, params(req, id));
      if (!x.rowCount) return res.status(409).json({ error: 'state' });
      if (after) after(x.rows[0], req);
      res.json({ chore: map(x.rows[0]) });
    }));

  const note = (req) => String((req.body || {}).note || '').slice(0, 200);
  // Child finishes a chore. On a two-part chore the first tap checks off part 1 (it stays theirs, and no longer
  // counts toward their limit), and the second tap finishes part 2 and sends it to a parent to check.
  // The app says which part it is finishing (part: 1 or 2), so a double tap never checks off both.
  act('done', needChild,
    `UPDATE chores SET
       part1_done_at = CASE WHEN part2_title IS NOT NULL AND part1_done_at IS NULL THEN now() ELSE part1_done_at END,
       status = CASE WHEN part2_title IS NOT NULL AND part1_done_at IS NULL THEN 'claimed' ELSE 'done' END,
       done_at = CASE WHEN part2_title IS NOT NULL AND part1_done_at IS NULL THEN NULL ELSE now() END
     WHERE id=$1 AND claimed_by=$2 AND status='claimed' AND kind='posted'
       AND ($3::int IS NULL
         OR ($3 = 1 AND part2_title IS NOT NULL AND part1_done_at IS NULL)
         OR ($3 = 2 AND (part2_title IS NULL OR part1_done_at IS NOT NULL)))
     RETURNING *`,
    (req, id) => {
      const part = Number((req.body || {}).part);
      return [id, req.user.name, part === 1 || part === 2 ? part : null];
    },
    (c, req) => push.notify(parentNames(), c.status === 'claimed'
      ? { title: 'Part 1 done', body: cap(req.user.name) + ' did: ' + c.title + '. Next: ' + c.part2_title, tag: 'part1' + c.id }
      : { title: 'Ready to check', body: cap(req.user.name) + ' finished: ' + c.title + (c.part2_title ? ' and ' + c.part2_title : ''), tag: 'review' + c.id }));
  act('return', needParent,
    "UPDATE chores SET status='claimed', done_at=NULL, review_note=$2 WHERE id=$1 AND status='done' AND kind='posted' RETURNING *",
    (req, id) => [id, note(req)],
    (c) => push.notify([c.claimed_by], { title: 'Sent back', body: c.title + (c.review_note ? ': ' + c.review_note : ''), tag: 'back' + c.id }));
  act('decline', needParent,
    "UPDATE chores SET status='declined', review_note=$2 WHERE id=$1 AND status='done' AND kind='self' RETURNING *",
    (req, id) => [id, note(req)],
    (c) => push.notify([c.claimed_by], { title: 'Not approved', body: c.title + (c.review_note ? ': ' + c.review_note : ''), tag: 'no' + c.id }));
  act('paid', needParent,
    "UPDATE chores SET status='paid', paid_at=now() WHERE id=$1 AND status='approved' RETURNING *",
    (req, id) => [id],
    (c) => push.notify([c.claimed_by], { title: 'You got paid', body: usd(c.amount_cents) + ' for ' + c.title, tag: 'paid' + c.id }));
  act('release', needParent,
    `UPDATE chores SET status = CASE WHEN due_at > now() THEN 'open' ELSE 'expired' END,
       claimed_by=NULL, claimed_at=NULL, part1_done_at=NULL WHERE id=$1 AND status='claimed' RETURNING *`,
    (req, id) => [id]);
  act('cancel', needParent,
    "UPDATE chores SET status='cancelled' WHERE id=$1 AND status IN ('open','claimed') RETURNING *",
    (req, id) => [id]);

  // Remove one finished chore from the list. Open, taken, waiting or unpaid chores must be cancelled or paid first.
  act('delete', needParent,
    "UPDATE chores SET hidden=true WHERE id=$1 AND NOT hidden AND status IN ('paid','expired','cancelled','declined') RETURNING *",
    (req, id) => [id]);

  app.use('/api/chores', r);
};
