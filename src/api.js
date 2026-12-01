// Loans & Savings API — runs inside the Cloudflare Worker, backed by D1.
// Handles every /api/* route the front end (public/index.html) calls.
//
// Storage model: each record in the app's arrays (customers, loans, savings…)
// is one row in `records`; every other top-level key (cfg, n) is one row in
// `meta`. Each write is a single atomic D1 batch guarded by a version number,
// so two people saving at once can't overwrite each other or reuse an id.

const KINDS = ['c', 'l', 'collectors', 'investors', 'expenses', 'savings', 'tellers', 'supervisors', 'admins'];
const STAFF = { a: 'admins', s: 'supervisors', t: 'tellers', c: 'collectors' };
const ROLE_OF = { owner: 'admin', admins: 'admin', supervisors: 'supervisor', tellers: 'teller', collectors: 'collector' };
const DEFAULT_CFG = { name: 'My Lending Co.', addr: '', phone: '', cur: 'UGX', pen: 5, logo: '', pin: '' };
const SESSION_HOURS = 12;          // absolute maximum length of one login
const DEFAULT_IDLE_MIN = 4;        // log out after this many minutes without use (Settings → idleMin)
// Wrong-PIN limit, per login name: after MAX_TRIES wrong PINs the name is locked. The first lock lasts
// LOCK_FIRST_MS; each further lock of the same name doubles (2, 4, 8 … max LOCK_MAX_MS) until 24 quiet hours pass.
const MAX_TRIES = 5, LOCK_FIRST_MS = 2 * 60_000, LOCK_MAX_MS = 60 * 60_000;
const TRIES_WINDOW_MS = 15 * 60_000, LOCK_RESET_MS = 24 * 36e5;
const IDLE_GRACE_MS = 20_000;      // allowance for slow networks before the server refuses the token
const idleMinOf = cfg => Math.min(240, Math.max(1, Number(cfg && cfg.idleMin) || DEFAULT_IDLE_MIN));

// Who may run which action (admins may run everything).
const SUPERVISOR_DENY = new Set([
  'del_customer', 'del_loan', 'del_savings', 'del_expense', 'del_payment', 'save_cfg', 'restore_backup', 'writeoff_loan',
  'add_staff', 'edit_staff', 'del_staff', 'add_investor', 'edit_investor', 'del_investor',
  'add_inv_pay', 'edit_inv_pay', 'del_inv_pay', 'repay_inv_principal',
]);
const FIELD_ALLOW = { collector: new Set(['add_payment', 'add_savings']), teller: new Set(['add_savings', 'add_customer', 'edit_customer']) };

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL, id INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id))',
  'CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS ver(id INTEGER PRIMARY KEY CHECK(id=1), v INTEGER NOT NULL, actor TEXT, action TEXT)',
  'INSERT OR IGNORE INTO ver(id,v) VALUES(1,0)',
  'CREATE TABLE IF NOT EXISTS guard(ok INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS login_fail(name TEXT PRIMARY KEY, fails INTEGER NOT NULL, last INTEGER NOT NULL, locked_until INTEGER NOT NULL DEFAULT 0, lockouts INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT, role TEXT, action TEXT NOT NULL, kind TEXT, rid TEXT, label TEXT, summary TEXT, before TEXT, after TEXT, ip TEXT, device TEXT)',
  'CREATE INDEX IF NOT EXISTS audit_at ON audit(at)',
  // Append-only: the database itself refuses any edit or deletion of a log entry.
  "CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed'); END",
  "CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'The activity log cannot be deleted'); END",
  'CREATE TABLE IF NOT EXISTS media(key TEXT PRIMARY KEY, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS subscription(id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, kind TEXT NOT NULL, uid INTEGER, created INTEGER NOT NULL, seen INTEGER)',
];

class HttpError extends Error { constructor(status, msg, extra) { super(msg); this.status = status; this.extra = extra; } }
const fail = (status, msg) => { throw new HttpError(status, msg); };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  // Older databases: add the "last used" column (fails harmlessly if it already exists).
  try { await db.prepare('ALTER TABLE sessions ADD COLUMN seen INTEGER').run(); } catch { }
  schemaReady = true;
}

// ---------- load / save ----------

async function load(db) {
  const [r, m, v, mk] = await db.batch([
    db.prepare('SELECT kind,id,data FROM records ORDER BY kind,id'),
    db.prepare('SELECT k,v FROM meta'),
    db.prepare('SELECT v,actor,action FROM ver WHERE id=1'),
    db.prepare('SELECT key FROM media'),
  ]);
  const S = { cfg: { ...DEFAULT_CFG }, n: 1 };
  const raw = { rec: {}, meta: new Map(), media: new Set(mk.results.map(x => x.key)) };
  for (const k of KINDS) { S[k] = []; raw.rec[k] = new Map(); }
  for (const row of r.results) {
    if (!raw.rec[row.kind]) continue;
    raw.rec[row.kind].set(row.id, row.data);
    S[row.kind].push(JSON.parse(row.data));
  }
  for (const row of m.results) { raw.meta.set(row.k, row.v); S[row.k] = JSON.parse(row.v); }
  const ver = v.results[0] || { v: 0 };
  return { S, raw, version: ver.v, actor: ver.actor, action: ver.action };
}

// Give every record a unique integer id and keep the id counter ahead of them.
function normalize(S) {
  S.cfg = S.cfg && typeof S.cfg === 'object' ? S.cfg : { ...DEFAULT_CFG };
  let max = 0;
  for (const k of KINDS) {
    S[k] = Array.isArray(S[k]) ? S[k].filter(x => x && typeof x === 'object') : [];
    for (const x of S[k]) { const n = Number(x.id); if (Number.isInteger(n) && n > max) max = n; }
  }
  S.n = Math.max(Number(S.n) || 1, max + 1);
  for (const k of KINDS) {
    const seen = new Set();
    for (const x of S[k]) {
      let n = Number(x.id);
      if (!Number.isInteger(n) || seen.has(n)) n = S.n++;
      x.id = n; seen.add(n);
    }
  }
}

// Split [kind,id,data] rows into JSON chunks small enough for one bound parameter.
function chunk(rows, limit = 900_000) {
  const out = []; let cur = [], size = 2;
  for (const r of rows) {
    const s = JSON.stringify(r).length + 1;
    if (cur.length && size + s > limit) { out.push(cur); cur = []; size = 2; }
    cur.push(r); size += s;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ---- Photos and ID scans ----
// Pictures are kept in their own table and the client records only hold a short "media:<key>"
// reference, so a save no longer reads, writes and returns every picture in the business.
// The app loads a picture from /api/media/<key> only when it is shown.
const isImg = v => typeof v === 'string' && /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v);
const isRef = v => typeof v === 'string' && /^media:[a-z0-9]+$/.test(v);
const newKey = (cid, kind) => 'c' + cid + kind + [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(36)).join('');
function externalize(S, existing, cap = Infinity) {
  const put = [], used = new Set();
  let n = 0;
  const take = (v, cid, kind) => {
    if (isRef(v)) { used.add(v.slice(6)); return v; }
    if (isImg(v)) {
      if (n >= cap) return v;                 // spread a big one-off migration over several requests
      const key = newKey(cid, kind); put.push([key, v]); used.add(key); n++; return 'media:' + key;
    }
    return v ? null : v;                       // anything else is not a picture: drop it
  };
  for (const c of S.c) {
    if (c.photo !== undefined) c.photo = take(c.photo, c.id, 'p');
    if (Array.isArray(c.docs)) c.docs = c.docs.filter(d => d && typeof d === 'object').map(d => ({ ...d, img: take(d.img, c.id, 'd') }));
  }
  const del = [...existing].filter(k => !used.has(k)); // replaced photos, removed documents, deleted clients
  return { put, del };
}
const needsMedia = S => S.c.some(c => isImg(c.photo) || (c.docs || []).some(d => d && isImg(d.img)));
function mediaStatements(db, { put, del }) {
  const st = [];
  for (const c of chunk(put)) st.push(db.prepare(`INSERT OR REPLACE INTO media(key,data)
    SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]') FROM json_each(?)`).bind(JSON.stringify(c)));
  if (del.length) st.push(db.prepare('DELETE FROM media WHERE key IN (SELECT value FROM json_each(?))').bind(JSON.stringify(del)));
  return st;
}
// Full copy with the pictures put back in (for backups).
async function withMedia(db, S) {
  const rows = (await db.prepare('SELECT key,data FROM media').all()).results, m = new Map(rows.map(r => [r.key, r.data]));
  const out = JSON.parse(JSON.stringify(S)), back = v => (isRef(v) && m.has(v.slice(6)) ? m.get(v.slice(6)) : v);
  for (const c of out.c) { if (c.photo) c.photo = back(c.photo); if (Array.isArray(c.docs)) c.docs = c.docs.map(d => ({ ...d, img: back(d.img) })); }
  return out;
}
async function routeMedia(db, request, key) {
  const sess = await session(db, request, false);
  if (sess.kind === 'super') fail(403, 'Staff only');
  await requireActive(db);
  const row = await db.prepare('SELECT data FROM media WHERE key=?').bind(key).first();
  if (!row) return new Response('Not found', { status: 404 });
  const [, type, b64] = row.data.match(/^data:(image\/[a-z]+);base64,(.*)$/) || [];
  if (!b64) return new Response('Not found', { status: 404 });
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  // Keys change whenever a picture changes, so the browser may keep it as long as it likes.
  return new Response(bytes, { headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' } });
}
async function routeAudit(db, request) {
  const me = await current(db, request);
  if (me.role !== 'admin') fail(403, 'Only the admin can see the activity log.');
  const u = new URL(request.url), q = k => u.searchParams.get(k) || '';
  const where = [], args = [];
  if (q('from')) { where.push('at>=?'); args.push(new Date(q('from') + 'T00:00:00Z').getTime()); }
  if (q('to')) { where.push('at<?'); args.push(new Date(q('to') + 'T00:00:00Z').getTime() + 864e5); }
  if (q('who')) { where.push('who=?'); args.push(q('who')); }
  if (q('action')) { where.push('action=?'); args.push(q('action')); }
  if (q('before')) { where.push('id<?'); args.push(Number(q('before'))); }
  const limit = Math.min(2000, Math.max(1, Number(q('limit')) || 300));
  const rows = (await db.prepare(`SELECT * FROM audit ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ${limit}`).bind(...args).all()).results;
  const who = (await db.prepare('SELECT DISTINCT who FROM audit WHERE who<>\'\' ORDER BY who').all()).results.map(r => r.who);
  return json({ rows, who, labels: ACTION_LABEL });
}
async function routeBackup(db, request) {
  const me = await current(db, request);
  if (me.role !== 'admin') fail(403, 'Only the admin can download a backup.');
  return json(await withMedia(db, me.loaded.S));
}

// ---- Activity log ----
// Who did what and when, with the record before and after. Written in the same database batch as the
// change itself (so a change can't happen without its log entry). PINs are never stored in the log.
const ACTION_LABEL = {
  add_customer: 'Added client', edit_customer: 'Edited client', del_customer: 'Deleted client',
  add_loan: 'Created loan', edit_loan: 'Edited loan', del_loan: 'Deleted loan', writeoff_loan: 'Write-off / reinstate loan',
  sched_loan: 'Changed repayment schedule', topup_loan: 'Topped up loan', add_payment: 'Recorded loan payment',
  edit_payment: 'Edited loan payment', del_payment: 'Deleted loan payment', add_savings: 'Savings deposit / withdrawal',
  del_savings: 'Deleted savings entry', add_expense: 'Added expense', edit_expense: 'Edited expense', del_expense: 'Deleted expense',
  add_investor: 'Added capital source', edit_investor: 'Edited capital source', del_investor: 'Deleted capital source',
  add_inv_pay: 'Paid investor', edit_inv_pay: 'Edited investor payment', del_inv_pay: 'Deleted investor payment',
  repay_inv_principal: 'Repaid investor principal', add_staff: 'Added staff account', edit_staff: 'Edited staff account',
  del_staff: 'Deleted staff account', save_cfg: 'Changed settings', restore_backup: 'Restored a backup', setup: 'Set up admin PIN',
};
const STAFF_KINDS = new Set(['collectors', 'tellers', 'supervisors', 'admins']);
const noPin = o => { if (!o || typeof o !== 'object') return o; const x = { ...o }; if ('pin' in x) x.pin = x.pin ? '••••' : ''; return x; };
function recLabel(S, k, x) {
  if (!x) return '';
  const money = n => `${S.cfg.cur || 'UGX'} ${Math.round(Number(n) || 0).toLocaleString('en-US')}`;
  if (k === 'c') return `${x.name || ''}${x.mno ? ' (' + x.mno + ')' : ''}`;
  if (k === 'l') { const c = S.c.find(y => y.id == x.c); return `Loan ${x.no || '#' + x.id}${c ? ' · ' + c.name : ''} · ${money(x.p)}`; }
  if (k === 'savings') { const c = S.c.find(y => y.id == x.c); return `${x.type === 'deposit' ? 'Deposit' : 'Withdrawal'} ${x.rc || ''} · ${money(x.a)}${c ? ' · ' + c.name : ''}`; }
  if (k === 'expenses') return `${x.cat || 'Expense'} · ${money(x.amt)}`;
  if (STAFF_KINDS.has(k)) return `${x.name || ''} (${{ collectors: 'collector', tellers: 'teller', supervisors: 'supervisor', admins: 'admin' }[k]})`;
  return x.name || String(x.id || '');
}
function changeSummary(k, b, a) {
  if (!b) return 'Created';
  if (!a) return 'Deleted (the full record is kept in this entry)';
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter(f => JSON.stringify(b[f]) !== JSON.stringify(a[f]));
  const out = [];
  if (k === 'l' && keys.includes('pay')) {
    const bp = b.pay || [], ap = a.pay || [];
    if (ap.length > bp.length) ap.slice(bp.length).forEach(p => out.push(`payment ${Math.round(p.a).toLocaleString('en-US')}${p.rc ? ' receipt ' + p.rc : ''}`));
    else if (ap.length < bp.length) out.push(`${bp.length - ap.length} payment(s) removed`);
    else out.push('payment details changed');
  }
  if (keys.includes('pin')) out.push('PIN changed');
  keys.filter(f => f !== 'pay' && f !== 'pin').forEach(f => out.push(f === 'pw' ? 'penalty waived' : f === 'rs' ? 're-scheduled' : f === 'wo' ? (a.wo ? 'written off' : 'reinstated') : f));
  return out.length ? 'Changed: ' + out.join(', ') : 'No visible change';
}
function auditRows(loaded, S, ctx, action) {
  const at = Date.now(), base = { at, who: ctx.who || '', role: ctx.role || '', action, ip: ctx.ip || '', device: ctx.device || '' };
  if (action === 'restore_backup') {
    const counts = KINDS.map(k => `${S[k].length} ${k === 'c' ? 'clients' : k === 'l' ? 'loans' : k}`).join(', ');
    return [{ ...base, kind: 'all', rid: '', label: 'Whole database', summary: `Replaced all data from a backup file: ${counts}`, before: '', after: '' }];
  }
  const rows = [];
  for (const k of KINDS) {
    const old = loaded.raw.rec[k], seen = new Set();
    for (const x of S[k]) {
      seen.add(x.id); const j = JSON.stringify(x), bj = old.get(x.id);
      if (bj === j) continue;
      const b = bj ? JSON.parse(bj) : null;
      rows.push({ ...base, kind: k, rid: String(x.id), label: recLabel(S, k, x), summary: changeSummary(k, b, x), before: b ? JSON.stringify(noPin(b)) : '', after: JSON.stringify(noPin(x)) });
    }
    for (const [id, bj] of old) if (!seen.has(id)) {
      const b = JSON.parse(bj);
      rows.push({ ...base, kind: k, rid: String(id), label: recLabel(loaded.S0 || S, k, b), summary: changeSummary(k, b, null), before: JSON.stringify(noPin(b)), after: '' });
    }
  }
  const oc = loaded.raw.meta.get('cfg'), nc = JSON.stringify(S.cfg);
  if (oc !== nc && action !== 'assign_numbers' && action !== 'move_pictures') {
    const b = oc ? JSON.parse(oc) : {}, a = S.cfg;
    const keys = Object.keys({ ...b, ...a }).filter(f => !['noSeq', 'acctN', 'refSR', 'refWD', 'acctSeq'].includes(f) && JSON.stringify(b[f]) !== JSON.stringify(a[f]));
    if (keys.length) rows.push({ ...base, kind: 'cfg', rid: '', label: 'Settings', summary: 'Changed: ' + keys.map(f => f === 'pin' ? 'admin PIN' : f).join(', '),
      before: JSON.stringify(noPin(Object.fromEntries(keys.map(f => [f, b[f]])))), after: JSON.stringify(noPin(Object.fromEntries(keys.map(f => [f, a[f]])))) });
  }
  return rows;
}
const AUDIT_COLS = ['at', 'who', 'role', 'action', 'kind', 'rid', 'label', 'summary', 'before', 'after', 'ip', 'device'];
function auditStatements(db, rows) {
  return chunk(rows.map(r => AUDIT_COLS.map(c => r[c] ?? ''))).map(c => db.prepare(`INSERT INTO audit(${AUDIT_COLS.join(',')})
    SELECT ${AUDIT_COLS.map((_, i) => `json_extract(value,'$[${i}]')`).join(',')} FROM json_each(?)`).bind(JSON.stringify(c)));
}
const reqInfo = request => ({ ip: request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || '',
  device: String(request.headers.get('User-Agent') || '').slice(0, 200) });
async function logEvent(db, entry) {
  try { await db.batch(auditStatements(db, [{ at: Date.now(), ...entry }])); } catch (e) { console.error('audit', e); }
}

function diffStatements(db, loaded, S, actor, action) {
  const st = [
    // Aborts the whole batch (NOT NULL violation) if someone else saved since we loaded.
    db.prepare('INSERT INTO guard(ok) SELECT NULL WHERE (SELECT v FROM ver WHERE id=1)<>?').bind(loaded.version),
  ];
  const ups = [], dels = [];
  for (const k of KINDS) {
    const old = loaded.raw.rec[k], seen = new Set();
    for (const x of S[k]) {
      const j = JSON.stringify(x); seen.add(x.id);
      if (old.get(x.id) !== j) ups.push([k, x.id, j]);
    }
    for (const id of old.keys()) if (!seen.has(id)) dels.push([k, id]);
  }
  for (const c of chunk(ups)) {
    st.push(db.prepare(`INSERT OR REPLACE INTO records(kind,id,data)
      SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]'), json_extract(value,'$[2]') FROM json_each(?)`).bind(JSON.stringify(c)));
  }
  if (dels.length) {
    st.push(db.prepare(`DELETE FROM records WHERE kind||':'||id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(dels.map(([k, id]) => `${k}:${id}`))));
  }
  for (const key of Object.keys(S)) {
    if (KINDS.includes(key)) continue;
    const j = JSON.stringify(S[key]);
    if (j !== undefined && loaded.raw.meta.get(key) !== j) st.push(db.prepare('INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)').bind(key, j));
  }
  for (const key of loaded.raw.meta.keys()) if (!(key in S)) st.push(db.prepare('DELETE FROM meta WHERE k=?').bind(key));
  st.push(db.prepare('UPDATE ver SET v=v+1, actor=?, action=? WHERE id=1').bind(actor, action));
  return st;
}

// Load → apply fn → write the difference atomically. Retries if another write won the race.
async function mutate(db, actor, action, fn, mediaCap = 30, ctx = null) {
  for (let attempt = 0; ; attempt++) {
    const loaded = await load(db);
    const S = loaded.S;
    const result = fn(S);
    normalize(S);
    assignNumbers(S);
    const media = externalize(S, loaded.raw.media, mediaCap);
    try {
      const log = ctx ? auditStatements(db, auditRows(loaded, S, ctx, action)) : [];
      await db.batch([...mediaStatements(db, media), ...diffStatements(db, loaded, S, actor, action), ...log]);
      return { S, result };
    } catch (e) {
      const msg = String(e && e.message) + String(e && e.cause && e.cause.message);
      if (msg.includes('guard.ok') && attempt < 12) { await new Promise(r => setTimeout(r, 15 + Math.random() * 40 * (attempt + 1))); continue; }
      if (msg.includes('guard.ok')) fail(409, 'The server is busy — please try again.');
      if (/too big|SQLITE_TOOBIG|string or blob/i.test(msg)) fail(413, 'A record is too large to save (over 2 MB). Use smaller photos/documents.');
      throw e;
    }
  }
}

// ---------- users & sessions ----------

function findUser(S, kind, uid) {
  if (kind === 'owner') return { name: S.cfg.adminName || 'Admin', owner: true, pin: S.cfg.pin };
  return (S[kind] || []).find(x => x.id === uid) || null;
}

// Non-admins never receive anyone's PIN.
function viewFor(S, role) {
  if (role === 'admin') return S;
  const V = { ...S, cfg: { ...S.cfg } };
  delete V.cfg.pin;
  for (const k of Object.values(STAFF)) V[k] = (S[k] || []).map(({ pin, ...rest }) => rest);
  return V;
}

const lower = s => String(s ?? '').trim().toLowerCase();
function nameTaken(S, n, kind, id) {
  n = lower(n);
  if (kind !== 'admin' && lower(S.cfg.adminName || 'Admin') === n) return true;
  return Object.entries(STAFF).some(([k, arr]) => (S[arr] || []).some(x => lower(x.name) === n && !(k === kind && x.id == id)));
}

function getToken(request) {
  const h = request.headers.get('Authorization') || '';
  if (h.startsWith('Bearer ') && h.length > 7) return h.slice(7).trim();
  return new URL(request.url).searchParams.get('token');
}

// touch=true means the person did something (a save, a page load, or the app's activity ping),
// which restarts the idle clock. Live-update streams don't count as activity.
async function session(db, request, touch = true) {
  const token = getToken(request);
  if (!token) fail(401, 'Please log in');
  const [r, c] = await db.batch([
    db.prepare('SELECT kind,uid,created,seen FROM sessions WHERE token=?').bind(token),
    db.prepare("SELECT v FROM meta WHERE k='cfg'"),
  ]);
  const row = r.results[0], now = Date.now();
  const cfg = c.results[0] ? JSON.parse(c.results[0].v) : {};
  const idleMs = idleMinOf(cfg) * 60_000 + IDLE_GRACE_MS;
  if (!row) fail(401, 'Session expired — please log in again');
  if (now - row.created > SESSION_HOURS * 36e5 || now - (row.seen || row.created) > idleMs) {
    await db.prepare('DELETE FROM sessions WHERE token=?').bind(token).run();
    fail(401, 'Logged out after inactivity — please log in again');
  }
  if (touch) await db.prepare('UPDATE sessions SET seen=? WHERE token=?').bind(now, token).run();
  return { token, kind: row.kind, uid: row.uid, role: ROLE_OF[row.kind] };
}

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}

// ---------- business logic (ported from the app's offline branch) ----------

const pad = (n, w) => String(n).padStart(w, '0');
const num = v => { const n = Number(v); if (!Number.isFinite(n)) fail(400, 'Invalid number'); return n; };
const need = (x, what) => x || fail(404, `${what} not found`);

function findReceipt(S, rc, skipLoan, skipIdx) {
  rc = lower(rc); if (!rc) return null;
  for (const l of S.l) for (let i = 0; i < (l.pay || []).length; i++) {
    if (l.id == skipLoan && i == skipIdx) continue;
    if (lower(l.pay[i].rc) === rc) return true;
  }
  return S.savings.some(t => lower(t.rc) === rc);
}
// ---- Reference numbers: letter + year + 4 digits, restarting each year ----
//   Member  M20260001  (year the member was registered)
//   Loan    L20260001  (year of the loan's start date)
//   Savings S20260001  (year of the first deposit)
// Keep this block identical to the copy in public/index.html (used when the app runs as an offline file).
const todayUTC = () => new Date().toISOString().slice(0, 10);
const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !isNaN(new Date(d));
const yearOf = dt => (/^\d{4}/.test(String(dt || '')) ? String(dt) : todayUTC()).slice(0, 4);
function usedNos(S) {
  const u = new Set();
  S.c.forEach(c => { if (c.mno) u.add(c.mno); if (c.acct) u.add(c.acct); });
  S.l.forEach(l => { if (l.no) u.add(l.no); });
  return u;
}
function nextNo(S, letter, dt, used) {
  const y = yearOf(dt), key = letter + y;
  const seq = S.cfg.noSeq = (S.cfg.noSeq && typeof S.cfg.noSeq === 'object') ? S.cfg.noSeq : {};
  let n = seq[key] || 1, no;
  do { no = key + pad(n, 4); n++; } while (used.has(no));
  seq[key] = n; used.add(no); return no;
}
const firstDate = list => list.filter(Boolean).sort()[0];
function needsNumbers(S) {
  return S.c.some(c => !c.mno || /^\d{8,}$/.test(c.acct || '') || (!c.acct && S.savings.some(t => t.c == c.id))) || S.l.some(l => !l.no);
}
// Fills in any missing number; never changes one that already exists (except adding the S to plain 2026xxxx savings numbers).
function assignNumbers(S) {
  const used = usedNos(S), byId = (a, b) => a.id - b.id;
  S.c.forEach(c => { if (/^\d{8,}$/.test(c.acct || '')) { used.delete(c.acct); c.acct = 'S' + c.acct; used.add(c.acct); } });
  S.c.slice().sort(byId).forEach(c => {
    if (!c.mno) c.mno = nextNo(S, 'M', c.joined || firstDate([...S.l.filter(l => l.c == c.id).map(l => l.d), ...S.savings.filter(t => t.c == c.id).map(t => t.dt)]), used);
    if (!c.acct) { const first = firstDate(S.savings.filter(t => t.c == c.id).map(t => t.dt)); if (first) c.acct = nextNo(S, 'S', first, used); }
  });
  S.l.slice().sort(byId).forEach(l => { if (!l.no) l.no = nextNo(S, 'L', l.d, used); });
}
function nextRef(S, prefix) {
  const key = 'ref' + prefix; let n = S.cfg[key] || 1, no;
  do { no = prefix + '-' + pad(n, 6); n++; } while (findReceipt(S, no));
  S.cfg[key] = n; return no;
}
// ---- Fees and the savings held as loan security (same rules and defaults as the app's Settings) ----
const CF = S => {
  const g = S.cfg, d = (v, x) => (v === undefined || v === null || v === '' ? x : Number(v));
  return { ins: d(g.insPct, 5), ff: d(g.formFee, 10000), sec: d(g.secPct, 20), wf: d(g.wFee, 1000), minw: d(g.minW, 10000), book: d(g.bookFee, 20000) };
};
const wFeeOf = (S, a) => (a > 0 ? CF(S).wf * Math.ceil(a / 1_000_000) : 0); // per 1,000,000 or part of it
const sd = t => (t.type == 'deposit' ? t.a : -(t.a + (t.fee || 0)));     // withdrawals also remove their fee
const savBal = (S, cid) => S.savings.filter(t => t.c == cid).reduce((s, t) => s + sd(t), 0);
// Loan balance, ported from the app's calc(): a loan holds savings until it is Paid or Topped up.
const addM = (d, m) => { const x = new Date(d); if (isNaN(x)) return null; x.setMonth(x.getMonth() + m); return x.toISOString().slice(0, 10); };
const dd = (a, b) => Math.floor((new Date(a) - new Date(b)) / 864e5);
// Savings stay held until the loan itself (principal + interest) is paid; late penalties are tracked separately.
const loanHolds = l => !l.top && (l.wo || (l.p + l.p * l.r / 100 * l.t + (l.adjI || 0) + (l.adjP || 0)) - (l.pay || []).reduce((s, x) => s + x.a, 0) >= 1);
const heldOf = (S, cid, exceptId) => S.l.filter(l => l.c == cid && l.hold > 0 && l.id !== exceptId && loanHolds(l)).reduce((s, l) => s + l.hold, 0);
const availOf = (S, cid, exceptId) => savBal(S, cid) - heldOf(S, cid, exceptId);
const fmtN = (S, n) => `${S.cfg.cur || 'UGX'} ${Math.round(n).toLocaleString('en-US')}`;
// Opening a savings account: the server picks the number and charges the savings book fee (company income).
function openAcct(S, c, by) {
  c.acct = nextNo(S, 'S', todayUTC(), usedNos(S));
  c.bf = CF(S).book; c.bd = todayUTC(); c.bby = by;
}
// New-loan rules: savings account required, and the client's available savings must cover the hold.
function loanTerms(S, cid, p, af) {
  const cf = CF(S), c = S.c.find(x => x.id == cid);
  if (!c || !c.acct) fail(400, `This client has no savings account with us. No account means no loan. Open a savings account first (savings book fee ${fmtN(S, cf.book)}).`);
  const ins = Math.round(p * cf.ins / 100), hold = Math.ceil(p * cf.sec / 100), avail = availOf(S, cid);
  if (p - ins - af <= 0) fail(400, 'The loan is too small to cover the insurance and appraisal fee.');
  if (avail < hold) fail(400, `The client needs at least ${cf.sec}% of the loan (${fmtN(S, hold)}) available in savings. Available now: ${fmtN(S, avail)}. Deposit at least ${fmtN(S, hold - avail)} more.`);
  return { ins, ipct: cf.ins, hold, hpct: cf.sec };
}
const strip = (o, ...keys) => { const x = { ...(o || {}) }; keys.forEach(k => delete x[k]); return x; };

function runAction(S, action, p, me) {
  p = p || {};
  const byId = (arr, id, what) => need(S[arr].find(x => x.id == id), what);
  switch (action) {
    // customers
    case 'add_customer': {
      const c = { ...strip(p, 'id', 'acct', 'mno', 'bf', 'bd', 'bby'), joined: p.joined || todayUTC(), id: S.n++ };
      if (p.acct) openAcct(S, c, me.user.name); // the app asks for a savings account at registration
      S.c.push(c); return;
    }
    case 'edit_customer': {
      const c = byId('c', p.id, 'Customer'), d = p.data || {};
      // Tellers may open a savings account for an existing client, but not change the client's details.
      if (me.role === 'teller') {
        if (c.acct) fail(403, 'This client already has a savings account. Ask a supervisor to change client details.');
        if (!d.acct) fail(403, 'Tellers can only open a savings account here. Ask a supervisor to change client details.');
        openAcct(S, c, me.user.name); return;
      }
      // Loan form fee records: only the admin may remove one (it is company income).
      if (me.role !== 'admin' && d.lff !== undefined) {
        const keep = new Set((d.lff || []).map(e => e && e.id));
        if ((c.lff || []).some(e => !keep.has(e.id))) fail(403, 'Only the admin can delete a loan form fee record.');
      }
      Object.assign(c, strip(d, 'id', 'acct', 'mno', 'joined', 'bf', 'bd', 'bby'));
      if (!c.acct && d.acct) openAcct(S, c, me.user.name); // "Open savings account"
      return;
    }
    case 'del_customer': {
      if (savBal(S, p.id) > 0) fail(400, 'This client still has savings. Withdraw it first.');
      S.l = S.l.filter(l => l.c != p.id); S.c = S.c.filter(c => c.id != p.id); S.savings = S.savings.filter(t => t.c != p.id); return;
    }
    // loans
    case 'add_loan': {
      byId('c', p.c, 'Customer');
      const P = num(p.p), af = Math.max(0, Number(p.af) || 0);
      S.l.push({ ...strip(p, 'id', 'no', 'pwd', 'pw'), ...loanTerms(S, p.c, P, af), af, ff: 0, id: S.n++, pay: [], wo: null }); return;
    }
    case 'edit_loan': {
      const l = byId('l', p.id, 'Loan'), d = p.data || {};
      if (me.role !== 'admin') {
        // A re-schedule rolls the penalty so far into the new plan and restarts penalty counting (pwd);
        // changing pwd without adding a re-schedule entry would quietly wipe a penalty, so that stays admin-only.
        const newRs = (d.rs || []).slice((l.rs || []).length);
        const waives = (d.pwd !== undefined && d.pwd !== l.pwd && !newRs.length) || (d.pw !== undefined && (d.pw || []).length !== (l.pw || []).length)
          || newRs.some(r => r && r.waived > 0);
        if (waives) fail(403, 'Only the admin can waive a late penalty.');
      }
      Object.assign(l, strip(d, 'id', 'pay', 'no')); return;
    }
    case 'del_loan': { S.l = S.l.filter(l => l.id != p.id); return; }
    case 'writeoff_loan': { byId('l', p.id, 'Loan').wo = p.on ? { date: p.date } : null; return; }
    case 'sched_loan': {
      const l = byId('l', p.id, 'Loan');
      if (p.schedType === 'manual') { l.schedType = 'manual'; l.schedRows = p.schedRows || []; } else { l.schedType = 'auto'; delete l.schedRows; }
      return;
    }
    case 'topup_loan': {
      const old = byId('l', p.oldId, 'Loan');
      if (old.top) fail(409, 'This loan has already been topped up.');
      // New money in a top-up follows the same rules as a new loan (insurance, savings hold).
      if (p.addlLoan) Object.assign(p.addlLoan, loanTerms(S, old.c, num(p.addlLoan.p), 0), { af: 0, ff: 0 });
      const rolloverId = S.n++; S.l.push({ ...strip(p.rolloverLoan, 'id', 'no'), id: rolloverId });
      let addlId = null;
      if (p.addlLoan) { addlId = S.n++; S.l.push({ ...strip(p.addlLoan, 'id', 'no'), id: addlId }); }
      old.top = { date: p.date, into: addlId ? [rolloverId, addlId] : [rolloverId] };
      return { rolloverId, addlId };
    }
    // loan payments
    case 'add_payment': {
      const l = byId('l', p.loanId, 'Loan'), pay = { ...p.payment, a: num(p.payment && p.payment.a) };
      if (pay.rc && findReceipt(S, pay.rc)) fail(409, `Receipt "${pay.rc}" is already used. Each receipt number can only be entered once.`);
      if (me.role === 'collector') { pay.by = me.user.name; pay.cby = me.user.id; }
      // The payment date decides which installments were paid on time, so an earlier date removes late
      // penalties. Only the admin may date a payment before today; everyone else's payments are dated today.
      const today = todayUTC();
      if (me.role !== 'admin' || !isDay(pay.dt)) pay.dt = today;
      if (pay.dt > today) fail(400, 'A payment cannot be dated in the future.');
      pay.en = today; pay.eby = me.user.name;
      l.pay = l.pay || []; l.pay.push(pay);
      return { paymentIndex: l.pay.length - 1 };
    }
    case 'edit_payment': {
      const l = byId('l', p.loanId, 'Loan'), pay = need(l.pay[p.index], 'Payment');
      if (!['dt', 'a', 'rc', 'by'].includes(p.key)) fail(400, 'Field cannot be edited');
      if ((p.key === 'dt' || p.key === 'a') && me.role !== 'admin') fail(403, 'Only the admin can change the date or amount of a recorded payment.');
      if (p.key === 'dt' && (!isDay(p.value) || p.value > todayUTC())) fail(400, 'Enter a valid payment date that is not in the future.');
      if (p.key === 'rc' && findReceipt(S, p.value, l.id, p.index)) fail(409, `Receipt "${p.value}" is already used.`);
      pay[p.key] = p.key === 'a' ? num(p.value) : p.value; return;
    }
    case 'del_payment': { const l = byId('l', p.loanId, 'Loan'); need(l.pay[p.index], 'Payment'); l.pay.splice(p.index, 1); return; }
    // savings
    case 'add_savings': {
      const cid = p.cid ?? p.c; byId('c', cid, 'Customer');
      const type = me.role === 'collector' ? 'deposit' : p.type;
      if (type !== 'deposit' && type !== 'withdraw') fail(400, 'Invalid transaction type');
      const a = num(p.a); if (!(a > 0)) fail(400, 'Enter an amount');
      const c = S.c.find(x => x.id == cid);
      if (!c.acct) fail(400, `This client has no savings account yet. A teller or supervisor must open one first (savings book fee ${fmtN(S, CF(S).book)}).`);
      let fee = 0;
      if (type === 'withdraw') {
        const cf = CF(S), avail = availOf(S, cid); fee = wFeeOf(S, a);
        if (a < cf.minw) fail(400, `The minimum withdrawal is ${fmtN(S, cf.minw)}.`);
        if (a + fee > avail) fail(400, `Withdrawal of ${fmtN(S, a)} plus the withdrawal fee of ${fmtN(S, fee)} (${fmtN(S, a + fee)}) is more than the savings available to withdraw (${fmtN(S, avail)}).`);
      }
      const rc = nextRef(S, type === 'deposit' ? 'SR' : 'WD');
      const t = {
        id: S.n++, c: cid, dt: p.dt, tm: p.tm, type, a, rc, by: me.user.name,
        cby: me.role === 'collector' ? me.user.id : null, tid: me.role === 'teller' ? me.user.id : null, ver: type === 'withdraw', fee,
      };
      S.savings.push(t);
      return { transaction: t };
    }
    case 'del_savings': { S.savings = S.savings.filter(t => t.id != p.id); return; }
    // expenses
    case 'add_expense': { S.expenses.push({ ...strip(p, 'id'), id: S.n++ }); return; }
    case 'edit_expense': { Object.assign(byId('expenses', p.id, 'Expense'), strip(p.data, 'id')); return; }
    case 'del_expense': { S.expenses = S.expenses.filter(x => x.id != p.id); return; }
    // investors / capital
    case 'add_investor': { S.investors.push({ ...strip(p, 'id'), id: S.n++, pay: [], principalRepaid: null }); return; }
    case 'edit_investor': { Object.assign(byId('investors', p.id, 'Investor'), strip(p.data, 'id', 'pay')); return; }
    case 'del_investor': { S.investors = S.investors.filter(x => x.id != p.id); return; }
    case 'add_inv_pay': { const i = byId('investors', p.id, 'Investor'); (i.pay = i.pay || []).push({ ...p.payment, a: num(p.payment && p.payment.a) }); return; }
    case 'edit_inv_pay': {
      const pay = need(byId('investors', p.id, 'Investor').pay[p.index], 'Payment');
      if (!['dt', 'a'].includes(p.key)) fail(400, 'Field cannot be edited');
      pay[p.key] = p.key === 'a' ? num(p.value) : p.value; return;
    }
    case 'del_inv_pay': { const i = byId('investors', p.id, 'Investor'); need(i.pay[p.index], 'Payment'); i.pay.splice(p.index, 1); return; }
    case 'repay_inv_principal': { byId('investors', p.id, 'Investor').principalRepaid = p.repaid; return; }
    // staff
    case 'add_staff': case 'edit_staff': case 'del_staff': {
      const arr = STAFF[p.kind] || fail(400, 'Unknown staff type');
      if (p.kind === 'a' && !me.user.owner) fail(403, 'Only the owner admin can manage admin accounts.');
      if (action === 'del_staff') {
        if (ROLE_OF[arr] === me.role && me.user.id == p.id) fail(400, 'You cannot delete the account you are logged in with.');
        S[arr] = S[arr].filter(x => x.id != p.id); return;
      }
      const name = String(p.name || '').trim(), pin = String(p.pin || '').trim();
      if (!name || pin.length < 4) fail(400, 'Enter a name and a PIN of at least 4 digits');
      if (nameTaken(S, name, p.kind, p.id)) fail(409, `The name "${name}" is already used by another account.`);
      if (action === 'edit_staff') Object.assign(byId(arr, p.id, 'Account'), { name, pin });
      else S[arr].push({ id: S.n++, name, pin });
      return;
    }
    // settings & backup
    case 'save_cfg': {
      const o = strip(p, 'acctN', 'acctSeq', 'noSeq', 'refSR', 'refWD');
      if (!me.user.owner) { delete o.pin; delete o.adminName; }
      if (o.adminName !== undefined && nameTaken(S, o.adminName, 'admin')) fail(409, `The name "${o.adminName}" is already used.`);
      if (o.pin !== undefined && String(o.pin).trim().length < 4) fail(400, 'PIN must be at least 4 digits');
      if (o.idleMin !== undefined) o.idleMin = idleMinOf({ idleMin: o.idleMin });
      Object.assign(S.cfg, o); return;
    }
    case 'restore_backup': {
      if (!me.user.owner) fail(403, 'Only the owner admin can restore a backup.');
      if (!p.c || !p.l || !p.cfg) fail(400, 'Invalid backup file');
      for (const k of Object.keys(S)) delete S[k];
      Object.assign(S, p);
      for (const k of KINDS) S[k] = Array.isArray(S[k]) ? S[k] : [];
      normalize(S);
      return;
    }
    default: fail(400, `Unknown action: ${action}`);
  }
}

function allowed(role, action) {
  if (role === 'admin') return true;
  if (role === 'supervisor') return !SUPERVISOR_DENY.has(action);
  return !!(FIELD_ALLOW[role] && FIELD_ALLOW[role].has(action));
}

// ---------- routes ----------

async function body(request) {
  try { return await request.json(); } catch { fail(400, 'Invalid JSON'); }
}

// ---- Subscription ----
// Kept in its own table (not part of the business data), so restoring a backup can't change it.
// Staff never see it while it is active; when it lapses every staff login and save is refused
// with a "contact your supplier" message until the supplier renews it on /super.
const SUB_DAYS = 30;
const addDays = (d, n) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
async function getSub(db) {
  const row = await db.prepare('SELECT data FROM subscription WHERE id=1').first();
  if (row) return JSON.parse(row.data);
  const start = todayUTC();
  const sub = { start, paidUntil: addDays(start, SUB_DAYS - 1), contact: '', locked: false,
    history: [{ at: new Date().toISOString(), what: `Subscription started: ${SUB_DAYS} days, ${start} to ${addDays(start, SUB_DAYS - 1)}` }] };
  await db.prepare('INSERT OR IGNORE INTO subscription(id,data) VALUES(1,?)').bind(JSON.stringify(sub)).run();
  return JSON.parse((await db.prepare('SELECT data FROM subscription WHERE id=1').first()).data);
}
function subStatus(sub) {
  const daysLeft = dd(sub.paidUntil, todayUTC()) + 1; // paid-until day itself still counts
  return { active: !sub.locked && daysLeft > 0, daysLeft: Math.max(0, daysLeft), locked: !!sub.locked };
}
const PROVIDER = 'Venus Data Systems'; // the company hosting the system, named on the lock screen
const RETAIN_DAYS = 7;                  // records are kept this many days after the lock (stated on the lock screen)
// Everything the lock screen shows. Nothing is deleted automatically - deleting is a manual decision.
function lockInfo(sub) {
  const since = sub.locked ? (sub.lockedAt || todayUTC()) : addDays(sub.paidUntil, 1);
  const keep = Number(sub.retainDays) > 0 ? Number(sub.retainDays) : RETAIN_DAYS, deleteAfter = addDays(since, keep);
  return { locked: true, provider: PROVIDER, since, retainDays: keep, deleteAfter, daysToDelete: Math.max(0, dd(deleteAfter, todayUTC())),
    price: sub.price || '', contact: sub.contact || '' };
}
const lockedMsg = sub => { const L = lockInfo(sub);
  return `Your ${PROVIDER} subscription expired on ${L.since}. The system is locked. Your records are kept for ${L.retainDays} days only, until ${L.deleteAfter}; after that they may be permanently deleted. Contact ${PROVIDER} to renew.` + (sub.contact ? ' ' + sub.contact : ''); };
async function requireActive(db) {
  const sub = await getSub(db);
  if (!subStatus(sub).active) throw new HttpError(402, lockedMsg(sub), lockInfo(sub));
}

async function routeInfo(db) {
  const { S } = await load(db);
  const sub = await getSub(db), st = subStatus(sub);
  return json({ hasPin: !!S.cfg.pin, name: S.cfg.name, ...(st.active ? {} : { ...lockInfo(sub), error: lockedMsg(sub) }) });
}

// ---- Super admin (the hosting company, Venus Data Systems) ----
// One password, stored as the Cloudflare secret SUPER_ADMIN_PASSWORD - never in the code or the database.
async function sha(s) { return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)))); }
async function sameSecret(a, b) { const x = await sha(a), y = await sha(b); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0; }
const SUPER = '__super_admin__';
async function routeSuperLogin(db, env, request) {
  if (!env.SUPER_ADMIN_PASSWORD) fail(503, 'The super admin password has not been set up yet. Add the secret SUPER_ADMIN_PASSWORD to this Worker in Cloudflare.');
  const { password } = await body(request);
  if (!password) fail(400, 'Enter the password');
  const r = await reserveAttempt(db, SUPER, 'passwords');
  if (!(await sameSecret(password, env.SUPER_ADMIN_PASSWORD))) { await logEvent(db, { who: 'Super admin', role: 'super', action: 'login_failed', summary: 'Wrong super admin password', ...reqInfo(request) }); await attemptFailed(db, SUPER, r, 'Wrong password.'); }
  await logEvent(db, { who: 'Super admin', role: 'super', action: 'login', summary: 'Super admin logged in', ...reqInfo(request) });
  await db.prepare('UPDATE login_fail SET fails=0 WHERE name=?').bind(SUPER).run();
  const token = newToken();
  await db.prepare('INSERT INTO sessions(token,kind,uid,created,seen) VALUES(?,?,?,?,?)').bind(token, 'super', null, Date.now(), Date.now()).run();
  return json({ token });
}
async function superSession(db, request) {
  const sess = await session(db, request, true);
  if (sess.kind !== 'super') fail(403, 'Super admin only');
  return sess;
}
async function superView(db) {
  const sub = await getSub(db), { S } = await load(db);
  return { ...sub, ...subStatus(sub), retainDays: Number(sub.retainDays) > 0 ? Number(sub.retainDays) : RETAIN_DAYS, lockPreview: lockInfo(sub), provider: PROVIDER, today: todayUTC(), business: S.cfg.name || '',
    counts: { customers: S.c.length, loans: S.l.length, savings: S.savings.length, staff: ['admins', 'supervisors', 'tellers', 'collectors'].reduce((n, k) => n + S[k].length, 0) + 1 } };
}
async function routeSuperUpdate(db, request) {
  await superSession(db, request);
  const p = await body(request), sub = await getSub(db), st = subStatus(sub), log = what => sub.history.unshift({ at: new Date().toISOString(), what });
  const isDate = d => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !isNaN(new Date(d));
  if (p.op === 'extend') {
    const days = Math.round(Number(p.days));
    if (!(days >= 1 && days <= 3660)) fail(400, 'Enter a number of days between 1 and 3660');
    // Renewing an expired subscription starts from today; renewing early adds to the current end date.
    const from = st.daysLeft > 0 ? addDays(sub.paidUntil, 1) : todayUTC();
    sub.paidUntil = addDays(from, days - 1); sub.locked = false;
    log(`Renewed ${days} days: ${from} to ${sub.paidUntil}` + (p.note ? ` · ${String(p.note).slice(0, 200)}` : ''));
  } else if (p.op === 'dates') {
    if (!isDate(p.start) || !isDate(p.paidUntil) || p.paidUntil < p.start) fail(400, 'Enter a valid start date and paid-until date');
    sub.start = p.start; sub.paidUntil = p.paidUntil; log(`Dates set: start ${p.start}, paid until ${p.paidUntil}`);
  } else if (p.op === 'contact') {
    sub.contact = String(p.contact || '').slice(0, 300); log('Contact message changed');
  } else if (p.op === 'terms') {
    const days = Math.round(Number(p.retainDays));
    if (!(days >= 1 && days <= 365)) fail(400, 'Days to keep records must be between 1 and 365');
    sub.retainDays = days; sub.price = String(p.price || '').trim().slice(0, 40);
    log(`Lock screen terms: records kept ${days} days` + (sub.price ? `, renewal price ${sub.price}` : ''));
  } else if (p.op === 'lock') { sub.locked = true; sub.lockedAt = todayUTC(); log('Locked by super admin');
  } else if (p.op === 'unlock') { sub.locked = false; log('Unlocked by super admin');
  } else fail(400, 'Unknown change');
  sub.history = sub.history.slice(0, 200);
  await logEvent(db, { who: 'Super admin', role: 'super', action: 'subscription', label: 'Subscription', summary: sub.history[0] ? sub.history[0].what : p.op, ...reqInfo(request) });
  await db.prepare('UPDATE subscription SET data=? WHERE id=1').bind(JSON.stringify(sub)).run();
  if (!subStatus(sub).active) await db.prepare("DELETE FROM sessions WHERE kind<>'super'").run(); // locking logs staff out
  return json(await superView(db));
}

async function routeSetup(db, request) {
  const { pin } = await body(request);
  if (String(pin || '').length < 4) fail(400, 'PIN must be at least 4 digits');
  await mutate(db, 'Setup', 'setup', S => {
    if (S.cfg.pin) fail(409, 'The admin PIN is already set. Please log in.');
    S.cfg.pin = String(pin);
  });
  return json({ success: true });
}

// Reserve this login attempt before checking the PIN/password (one atomic statement), so a burst of
// simultaneous guesses still only gets MAX_TRIES checked.
async function reserveAttempt(db, n, what = 'PINs for this name') {
  const now = Date.now();
  const att = await db.prepare(`INSERT INTO login_fail(name,fails,last,locked_until,lockouts) VALUES(?,1,?,0,0)
    ON CONFLICT(name) DO UPDATE SET
      lockouts = CASE WHEN login_fail.last < ? THEN 0 ELSE login_fail.lockouts END,
      fails = CASE WHEN login_fail.locked_until > ? THEN login_fail.fails
                   WHEN login_fail.last < ? THEN 1 ELSE login_fail.fails + 1 END,
      last = excluded.last
    RETURNING fails, locked_until, lockouts`).bind(n, now, now - LOCK_RESET_MS, now, now - TRIES_WINDOW_MS).first();
  const waitMsg = until => { const sec = Math.max(1, Math.ceil((until - now) / 1000)), m = Math.floor(sec / 60), r = sec % 60;
    return `Too many wrong ${what}. Try again in ${m ? m + ' min' + (r ? ' ' + r + ' s' : '') : r + ' s'}.`; };
  if (att.locked_until > now) fail(429, waitMsg(att.locked_until));
  if (att.fails > MAX_TRIES) fail(429, `Too many wrong ${what}. Please wait and try again.`);
  return { att, now, waitMsg };
}
async function attemptFailed(db, n, { att, now, waitMsg }, msg) {
  if (att.fails >= MAX_TRIES) {
    const until = now + Math.min(LOCK_MAX_MS, LOCK_FIRST_MS * 2 ** att.lockouts);
    await db.prepare('UPDATE login_fail SET locked_until=?, lockouts=lockouts+1, fails=0 WHERE name=?').bind(until, n).run();
    fail(429, waitMsg(until));
  }
  const left = MAX_TRIES - att.fails;
  fail(401, `${msg} ${left} attempt${left > 1 ? 's' : ''} left.`);
}

// Every login attempt is logged: who was tried, from where, and how it ended.
async function routeLoginLogged(db, request) {
  let name = ''; try { name = String((await request.clone().json()).name || '').trim(); } catch { }
  try {
    const res = await routeLogin(db, request), d = await res.clone().json();
    await logEvent(db, { who: d.user ? d.user.name : name, role: d.role || '', action: 'login', summary: 'Logged in', ...reqInfo(request) });
    return res;
  } catch (e) {
    if (e instanceof HttpError && [401, 429, 409].includes(e.status))
      await logEvent(db, { who: name, role: '', action: e.status === 429 ? 'login_blocked' : 'login_failed', summary: e.message, ...reqInfo(request) });
    throw e;
  }
}
async function routeLogin(db, request) {
  const { name, pin } = await body(request);
  const n = lower(name), p = String(pin || '');
  if (!n || !p) fail(400, 'Enter your name and PIN');
  const { att, now, waitMsg } = await reserveAttempt(db, n);
  await requireActive(db); // subscription lapsed: nobody logs in until the supplier renews it
  const { S } = await loadNumbered(db);
  const hits = [];
  if (S.cfg.pin && n === lower(S.cfg.adminName || 'Admin') && p === S.cfg.pin) hits.push({ kind: 'owner', uid: null });
  for (const arr of Object.values(STAFF)) for (const u of S[arr]) if (lower(u.name) === n && String(u.pin) === p) hits.push({ kind: arr, uid: u.id });
  if (!hits.length) {
    if (att.fails >= MAX_TRIES) {
      const until = now + Math.min(LOCK_MAX_MS, LOCK_FIRST_MS * 2 ** att.lockouts);
      await db.prepare('UPDATE login_fail SET locked_until=?, lockouts=lockouts+1, fails=0 WHERE name=?').bind(until, n).run();
      fail(429, waitMsg(until));
    }
    await attemptFailed(db, n, { att, now, waitMsg }, 'Name or PIN is incorrect.');
  }
  // Correct PIN: clear the wrong-PIN count, but keep the lock history (it clears after 24 quiet hours),
  // so the real user logging in doesn't hand a guesser fresh short locks.
  await db.prepare('UPDATE login_fail SET fails=0 WHERE name=?').bind(n).run();
  if (hits.length > 1) fail(409, 'Two accounts share this name and PIN — ask the admin to give one a different name.');
  const { kind, uid } = hits[0], role = ROLE_OF[kind], token = newToken();
  await db.batch([
    // Clear out logins that have expired, then record this one.
    db.prepare('DELETE FROM sessions WHERE created<? OR COALESCE(seen,created)<?').bind(Date.now() - SESSION_HOURS * 36e5, Date.now() - 240 * 60_000 - IDLE_GRACE_MS),
    db.prepare('INSERT INTO sessions(token,kind,uid,created,seen) VALUES(?,?,?,?,?)').bind(token, kind, uid, Date.now(), Date.now()),
  ]);
  return json({ token, role, user: findUser(S, kind, uid), state: viewFor(S, role) });
}

// Existing records (from before numbering, or a restored backup) get their numbers on first open.
async function loadNumbered(db) {
  let loaded = await load(db);
  if (needsNumbers(loaded.S)) { await mutate(db, 'System', 'assign_numbers', () => {}); loaded = await load(db); }
  // Move pictures still stored inside client records into the media table, 15 per request.
  if (needsMedia(loaded.S)) { await mutate(db, 'System', 'move_pictures', () => {}, 15); loaded = await load(db); }
  return loaded;
}

async function current(db, request, touch = true) {
  const sess = await session(db, request, touch);
  if (sess.kind === 'super') fail(403, 'Use the super admin page');
  await requireActive(db);
  const loaded = await loadNumbered(db);
  const user = findUser(loaded.S, sess.kind, sess.uid);
  if (!user) fail(401, 'Your account no longer exists');
  return { ...sess, user, loaded };
}

async function routeMe(db, request) {
  const me = await current(db, request);
  return json({ role: me.role, user: me.user, state: viewFor(me.loaded.S, me.role) });
}

async function routeLogout(db, request) {
  const token = getToken(request);
  if (token) { const row = await db.prepare('SELECT kind,uid FROM sessions WHERE token=?').bind(token).first();
    if (row) { const { S } = await load(db), u = row.kind === 'super' ? { name: 'Super admin' } : findUser(S, row.kind, row.uid);
      await logEvent(db, { who: u ? u.name : '', role: row.kind === 'super' ? 'super' : ROLE_OF[row.kind] || '', action: 'logout', label: '', summary: 'Logged out', ...reqInfo(request) }); } }
  if (token) await db.prepare('DELETE FROM sessions WHERE token=?').bind(token).run();
  return json({ success: true });
}

async function routeAction(db, request) {
  const me = await current(db, request);
  const { action, payload } = await body(request);
  if (!allowed(me.role, action)) fail(403, 'You do not have permission to do this.');
  const { S, result } = await mutate(db, me.user.name, action, S => {
    // Re-resolve the user inside the write so a just-deleted account can't act.
    const user = need(findUser(S, me.kind, me.uid), 'Your account');
    return runAction(S, action, payload, { role: me.role, user });
  }, 30, { who: me.user.name, role: me.role, ...reqInfo(request) });
  return json({ success: true, result: result || null, state: viewFor(S, me.role) });
}

// Server-Sent Events: polls the version row and pushes the full state when it changes.
// The stream ends after ~25s; the browser reconnects automatically and resumes via Last-Event-ID.
async function routeEvents(db, request, ctx) {
  const me = await current(db, request, false);
  const enc = new TextEncoder();
  const { readable, writable } = new TransformStream();
  const w = writable.getWriter();
  const send = s => w.write(enc.encode(s));
  const lastSeen = Number(request.headers.get('Last-Event-ID'));
  const pushState = async () => {
    const L = await load(db);
    const user = findUser(L.S, me.kind, me.uid);
    if (!user) return false;
    await send(`id: ${L.version}\ndata: ${JSON.stringify({ type: 'sync', state: viewFor(L.S, me.role), actor: L.actor, action: L.action || '' })}\n\n`);
    return L.version;
  };
  const pump = (async () => {
    try {
      let version = me.loaded.version;
      await send(`retry: 1500\n`);
      if (Number.isFinite(lastSeen) && request.headers.get('Last-Event-ID') && lastSeen !== version) {
        const v = await pushState(); if (v === false) return; version = v;
      } else {
        await send(`id: ${version}\n: connected\n\n`);
      }
      const end = Date.now() + 25_000;
      while (Date.now() < end) {
        await new Promise(r => setTimeout(r, 2000));
        const row = await db.prepare('SELECT v FROM ver WHERE id=1').first();
        if (row && row.v !== version) { const v = await pushState(); if (v === false) return; version = v; }
        else await send(': ping\n\n');
      }
    } catch { /* client went away */ } finally { try { await w.close(); } catch { } }
  })();
  ctx.waitUntil(pump);
  return new Response(readable, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  const db = env.DB;
  if (!db) return json({ error: 'D1 binding "DB" is not configured for this Pages project.' }, 500);
  const path = new URL(request.url).pathname.replace(/\/+$/, '');
  const m = request.method;
  try {
    await ensureSchema(db);
    if (path === '/api/info' && m === 'GET') return await routeInfo(db);
    if (path === '/api/auth/setup' && m === 'POST') return await routeSetup(db, request);
    if (path === '/api/auth/login' && m === 'POST') return await routeLoginLogged(db, request);
    if (path === '/api/audit' && m === 'GET') return await routeAudit(db, request);
    if (path === '/api/auth/me' && m === 'GET') return await routeMe(db, request);
    if (path === '/api/auth/logout' && m === 'POST') return await routeLogout(db, request);
    if (path === '/api/auth/ping' && m === 'POST') { const ss = await session(db, request, true); if (ss.kind !== 'super') await requireActive(db); return json({ ok: true }); }
    if (path.startsWith('/api/media/') && m === 'GET') return await routeMedia(db, request, decodeURIComponent(path.slice(11)));
    if (path === '/api/backup' && m === 'GET') return await routeBackup(db, request);
    if (path === '/api/super/login' && m === 'POST') return await routeSuperLogin(db, env, request);
    if (path === '/api/super/status' && m === 'GET') { await superSession(db, request); return json(await superView(db)); }
    if (path === '/api/super/update' && m === 'POST') return await routeSuperUpdate(db, request);
    if (path === '/api/action' && m === 'POST') return await routeAction(db, request);
    if (path === '/api/events' && m === 'GET') return await routeEvents(db, request, context);
    return json({ error: 'Not found' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, ...(e.extra || {}) }, e.status);
    console.error(e);
    return json({ error: 'Server error: ' + (e && e.message || e) }, 500);
  }
}
