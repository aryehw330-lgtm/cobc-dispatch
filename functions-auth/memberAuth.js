// ── Who can sign in, and as what (Dec 17 2026) ──────────────────────────────────────────────
// The Google member sheet is where the office keeps the member list. It is NOT trusted for power:
//   • Admin / dispatch / search supervisor / equipment roles count only after an admin approved them.
//   • A new sign-in email on someone with one of those roles counts only after an admin approved it.
//   • PINs live here as salted scrypt hashes (secret pepper in Secret Manager), never in the sheet.
//     A 6-digit number typed in column F becomes a TEMPORARY PIN (7 days, must be changed at first
//     sign-in) once an admin approved it, only for members without one of those roles.
//   • A new member and any new sign-in email also wait for an admin. So the sheet alone lets nobody in.
// Taking someone off the sheet, or taking a role away there, works right away.
//
// Firestore (all blocked to app users except roleChecks, which admins may read):
//   memberAuth/{unit}        what sign-in uses
//   roleChecks/{unit}        waiting for an admin's Approve / No
//   serverState/authConfig   { mode: 'off' | 'on' }   off = the old way (sheet)
const crypto = require('crypto');
const TEMP_MS = 7 * 86400000, POWER = /admin|dispatch|search|equipment/;
const keyOf = s => String(s || '').toLowerCase().replace(/[^a-zÀ-ɏ֐-׿]/g, '');
const roles = s => [...new Set(String(s || '').toLowerCase().split(',').map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean))].sort();
const power = s => roles(s).filter(r => POWER.test(r));
const weak = p => p.length < 4 || /^(\d)\1+$/.test(p) || '01234567890'.includes(p) || '09876543210'.includes(p);
const pinProblem = p => !/^\d{6}$/.test(p) ? 'New PIN must be exactly 6 digits' : p[0] === '0' ? 'New PIN can\'t start with 0' : weak(p) ? 'That PIN is too easy to guess. Choose a different one' : '';
function randomPin() { for (;;) { const p = String(crypto.randomInt(100000, 1000000)); if (!weak(p)) return p; } }

// Pure. One sheet row + what we had → what counts now, and what needs an admin.
function settle(row, old) {
  old = old || {};
  const was = old.active === false ? {} : old, sheetPower = power(row.role), approved = (was.approved || []).filter(r => sheetPower.includes(r));
  const plain = roles(row.role).filter(r => !POWER.test(r));
  const emails = [...new Set((row.emails || []).map(e => String(e).toLowerCase().trim()).filter(Boolean))].sort();
  const joined = was.joined === true;                                    // an admin said yes to this person
  const okEmails = (was.okEmails || []).filter(e => emails.includes(e));
  const askRoles = sheetPower.filter(r => !approved.includes(r)), askEmails = emails.filter(e => !okEmails.includes(e));
  return { name: row.name || '', first: row.first || '', last: row.last || '', phone: row.phone || '', carAccess: !!row.carAccess, active: true, joined,
    approved, okEmails, emails: joined ? okEmails : [], role: [...approved, ...plain].sort().join(', ') || 'member',
    ask: (!joined || askRoles.length || askEmails.length) ? { join: !joined, roles: askRoles, emails: askEmails } : null };
}
const askKey = a => a ? (a.join ? 'new|' : '') + a.roles.join(',') + '|' + a.emails.join(',') + (a.pin ? '|pin' + a.pin : '') : '';

module.exports = function memberAuth(admin, norm, opt) {
  const db = () => admin.firestore(), col = () => db().collection('memberAuth'), cfg = () => db().collection('serverState').doc('authConfig');
  let _mode = null, _modeAt = 0;
  async function on() { if (_mode === null || Date.now() - _modeAt > 30000) { const s = await cfg().get(); _mode = (s.exists && s.data().mode) || 'off'; _modeAt = Date.now(); } return _mode === 'on'; }

  const N = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const scrypt = (pin, unit, salt) => new Promise((ok, no) => {
    const pep = opt.pepper(); if (!pep) return no(new Error('PIN key missing'));
    crypto.scrypt(crypto.createHmac('sha256', pep).update(unit + '|' + pin).digest(), salt, 32, N, (e, k) => e ? no(e) : ok(k));
  });
  async function makePin(unit, pin, extra) { const salt = crypto.randomBytes(16); return Object.assign({ v: 1, salt: salt.toString('base64'), hash: (await scrypt(pin, unit, salt)).toString('base64'), temp: false, exp: 0, setAt: Date.now() }, extra); }
  async function pinOk(unit, pin, rec) {
    if (!rec || !rec.hash) { await scrypt(pin, unit, Buffer.alloc(16)); return false; }   // same time whether or not they have a PIN
    const h = await scrypt(pin, unit, Buffer.from(rec.salt, 'base64'));
    return crypto.timingSafeEqual(h, Buffer.from(rec.hash, 'base64')) && !weak(pin) && !(rec.temp && rec.exp < Date.now());
  }
  const shape = (u, d) => ({ id: u.length === 1 && /\d/.test(u) ? '0' + u : u, unit: u.length === 1 && /\d/.test(u) ? '0' + u : u, name: d.name, first: d.first, last: d.last, firstName: d.first, lastName: d.last, phone: d.phone, carAccess: d.carAccess, status: d.role, role: d.role });
  async function get(unit) { const s = await col().doc(unit || 'x').get(); return s.exists && s.data().active !== false && s.data().joined ? s.data() : null; }
  async function byUnit(unit) { const d = await get(norm(unit)); return d ? shape(norm(unit), d) : null; }
  async function byEmail(email) {
    const q = await col().where('emails', 'array-contains', String(email).toLowerCase()).get();
    const hits = q.docs.filter(d => d.data().active !== false && d.data().joined).sort((a, b) => (b.data().approved || []).length - (a.data().approved || []).length);
    return hits.length ? Object.assign(shape(hits[0].id, hits[0].data()), { email }) : null;
  }
  async function byPin(unit, pin) {
    const d = await get(unit), ok = /^\d{4,8}$/.test(pin) && await pinOk(unit, pin, d && d.pin);
    return d && ok ? Object.assign(shape(unit, d), d.pin.temp ? { tempPin: true } : {}) : null;
  }

  // Copy the sheet. list = [{unit,name,first,last,phone,role,carAccess,emails[],typed}]
  // seed = first time only: today's roles, emails and PINs are taken as approved.
  // first = right after seeding: numbers in column F are the old PINs, so they are only wiped, never taken as new.
  let _syncAt = 0, _running = null;
  function sync(o) { if (_running) return _running; _running = _sync(o || {}).finally(() => { _running = null; }); return _running; }
  async function _sync(o) {
    const list = o.list || await opt.readSheet(); _syncAt = Date.now();
    const rows = {}, twice = [];
    for (const r of list || []) { const u = norm(r.unit); if (!u || !/^[A-Z0-9]{1,8}$/.test(u)) continue; if (rows[u]) { twice.push(u); continue; } rows[u] = r; }
    if (Object.keys(rows).length < (opt.min == null ? 50 : opt.min)) { console.error('memberSync: sheet looks wrong (' + Object.keys(rows).length + '), skipping'); return { skipped: true }; }
    const had = {}; (await col().get()).forEach(d => { had[d.id] = d.data(); });
    const gone = Object.keys(had).filter(u => had[u].active !== false && !rows[u]);
    const lose = Object.keys(rows).filter(u => had[u] && had[u].active !== false && (had[u].approved || []).some(r => !power(rows[u].role).includes(r)));
    if (gone.length > 15 || lose.length > 5) { console.error('memberSync: ' + gone.length + ' gone / ' + lose.length + ' lost roles at once, sheet looks wrong, skipping'); return { skipped: true, gone, lose }; }
    const checks = {}; (await db().collection('roleChecks').get()).forEach(d => { checks[d.id] = d.data(); });
    const marks = {}, fresh = [], rep = { members: 0, noPin: [], weakPin: [], twice, staff: [] }, cutNow = {};
    for (const [u, r] of Object.entries(rows)) {
      rep.members++;
      let old = had[u], pin = (old && old.pin) || null, wait = (old && old.waitPin) || null;
      // Number came back with another person's name: nothing of the old person carries over.
      if (old && old.active === false && keyOf(old.name) !== keyOf(r.name)) { old = null; pin = null; wait = null; await dropPasskeys(u); cutNow[u] = Date.now(); }
      if (o.seed) old = Object.assign({}, old, { active: true, joined: true, approved: power(r.role), okEmails: (r.emails || []).map(e => e.toLowerCase().trim()) });
      const now = settle(r, old), typed = String(r.typed || '').trim();
      if (now.approved.length) rep.staff.push(u);
      if (typed && o.seed) { if (weak(typed)) { pin = null; rep.weakPin.push(u); } else if (!(await pinOk(u, typed, pin))) pin = await makePin(u, typed); }
      else if (typed && (o.first || await pinOk(u, typed, pin))) { /* the PIN we already have, still showing in the sheet: keep it, only the mark changes */ }
      else if (typed) {
        if (now.approved.length) marks[u] = 'Reset in the app';
        else if (pinProblem(typed)) marks[u] = 'Use 6 other digits';
        else if (!(await pinOk(u, typed, wait))) { wait = await makePin(u, typed, { temp: true, exp: Date.now() + TEMP_MS, by: 'sheet' }); console.log('memberSync: temporary PIN from the sheet is waiting for approval, BC-' + u); }
      }
      if (!pin) rep.noPin.push(u);
      if (now.approved.length) wait = null;                                 // staff PINs never come from the sheet
      if (!marks[u] && !o.seed) { const w = wait || (now.ask && now.ask.join) ? 'Waiting for approval' : !pin ? 'Needs PIN' : pin.temp ? (pin.exp < Date.now() ? 'Temporary PIN expired' : 'Temporary') : 'Set'; if (w !== r.mark) marks[u] = w; }
      let ask = now.ask; delete now.ask;
      const base = askKey(ask); if (wait) ask = Object.assign({ join: false, roles: [], emails: [] }, ask, { pin: wait.setAt });
      const next = Object.assign({}, now, { pin: pin || null, waitPin: wait, denied: (had[u] && had[u].denied) || '' }, cutNow[u] ? { cutAt: cutNow[u] } : (had[u] && had[u].cutAt ? { cutAt: had[u].cutAt } : {}));
      const cur = Object.assign({}, had[u]); delete cur.at;
      if (JSON.stringify(sortKeys(next)) !== JSON.stringify(sortKeys(cur))) await saveSafely(u, next, had[u]);
      const k = askKey(ask);
      if (k && (wait || base !== next.denied)) {
        if (!checks[u] || checks[u].key !== k) { await db().collection('roleChecks').doc(u).set({ unit: u, name: now.name, join: !!ask.join, pin: !!wait, roles: ask.roles, emails: ask.emails, key: k, has: now.role, at: Date.now() }); fresh.push(u); }
      } else if (checks[u]) await db().collection('roleChecks').doc(u).delete();
    }
    for (const u of gone) await col().doc(u).set({ active: false, joined: false, waitPin: null, approved: [], okEmails: [], emails: [], at: Date.now() }, { merge: true });
    for (const u of Object.keys(checks)) if (!rows[u]) await db().collection('roleChecks').doc(u).delete();
    if (Object.keys(marks).length && opt.markSheet) { try { await opt.markSheet(marks); } catch (e) { console.error('memberSync: could not update column F', e.message); } }
    if (fresh.length && opt.notify) { try { await opt.notify(fresh.length === 1 ? '🔐 BC-' + fresh[0] + ' needs your approval' : '🔐 ' + fresh.length + ' member changes need your approval', 'The member sheet gives ' + (fresh.length === 1 ? 'this member' : 'BC-' + fresh.join(', BC-')) + ' access. Open Admin to approve or say no.'); } catch (e) { console.error('memberSync: alert failed', e.message); } }
    await tellRoles(); await tellCuts();
    rep.fresh = fresh; rep.gone = gone; rep.marks = Object.keys(marks).length;
    console.log('memberSync: members=' + rep.members + ' noPin=' + rep.noPin.length + ' waiting=' + fresh.join(',') + ' gone=' + gone.join(',') + (twice.length ? ' TWICE=' + twice.join(',') : ''));
    return rep;
  }
  const sortKeys = x => Array.isArray(x) ? x.map(sortKeys) : x && typeof x === 'object' ? Object.keys(x).sort().reduce((a, k) => (a[k] = sortKeys(x[k]), a), {}) : x;
  // A PIN or approval saved while the sheet was being read must win over our older copy.
  async function saveSafely(u, next, seen) {
    await db().runTransaction(async t => {
      const ref = col().doc(u), s = await t.get(ref), cur = s.exists ? s.data() : null;
      if (((cur && cur.at) || 0) !== ((seen && seen.at) || 0)) return;                    // changed meanwhile: next run handles it
      t.set(ref, Object.assign({}, next, { at: Date.now() }));
    });
  }
  // The equipment server decides who may do what with this list (approved roles), not with the sheet's own column.
  async function tellRoles() {
    if (!opt.sendRoles) return;
    try {
      const q = await col().where('active', '==', true).get(), map = {};
      q.forEach(d => { if ((d.data().approved || []).length) map[d.id] = d.data().role; });
      const key = JSON.stringify(sortKeys(map)), ref = db().collection('serverState').doc('rolesSent'), s = await ref.get();
      if (s.exists && s.data().key === key) return;
      const r = await opt.sendRoles(map); if (r && r.ok) await ref.set({ key, at: Date.now() });
    } catch (e) { console.error('tellRoles', e.message); }
  }
  // Dec 21 2026: the equipment server's 60-day pass must end when a PIN is set or reset, or the number goes to a
  // new person. It gets { unit: time } and refuses passes made before that time. Sent only when something changed.
  async function tellCuts() {
    if (!opt.sendCuts) return;
    try {
      const q = await col().where('active', '==', true).get(), map = {};
      q.forEach(d => { const x = d.data(), t = Math.max((x.pin && x.pin.setAt) || 0, x.cutAt || 0); if (t) map[d.id] = t; });
      const key = JSON.stringify(sortKeys(map)), ref = db().collection('serverState').doc('cutsSent'), s = await ref.get();
      if (s.exists && s.data().key === key) return;
      const r = await opt.sendCuts(map); if (r && r.ok) await ref.set({ key, at: Date.now() });
    } catch (e) { console.error('tellCuts', e.message); }
  }
  async function dropPasskeys(u) { const q = await db().collection('passkeys').where('unit', '==', u).get(); for (const d of q.docs) await d.ref.delete(); }
  // Someone couldn't sign in: maybe Layla added them a minute ago. At most once every 20 seconds.
  async function syncSoon() { if (Date.now() - _syncAt < 20000) return false; try { await sync(); return true; } catch (e) { console.error('memberSync', e.message); return false; } }

  async function setPin(unit, pin, extra) {
    const p = await makePin(unit, pin, extra); let done = false;
    await db().runTransaction(async t => { const r = col().doc(unit), s = await t.get(r); done = s.exists && s.data().active !== false && (s.data().joined || !!p.by); if (done) t.update(r, { pin: p, waitPin: null, at: Date.now() }); });
    if (done && opt.markSheet) opt.markSheet({ [unit]: p.temp ? 'Temporary' : 'Set' }).catch(() => {});
    if (done) await tellCuts();
    return done;
  }
  const log = (by, unit, detail) => db().collection('auditLog').add({ ts: Date.now(), by: 'BC-' + by, action: 'member access', detail: 'BC-' + unit + ': ' + detail });
  // Give what an admin allowed. want = { roles:[], emails:[] }: only what is on the sheet AND in want.
  async function approve(unit, want, by) {
    let out = null;
    await db().runTransaction(async t => {
      const r = col().doc(unit), c = db().collection('roleChecks').doc(unit), [s, k] = await t.getAll(r, c);
      if (!s.exists || !k.exists) { out = { ok: false, gone: true, error: 'Someone already answered this one' }; return; }
      const d = s.data(), q = k.data(); if (want.key != null && want.key !== q.key) { out = { ok: false, error: 'The sheet changed again. Look at the card once more' }; return; }
      const addR = want.key != null ? q.roles : q.roles.filter(x => (want.roles || []).includes(x));
      const all = want.key != null, approved = [...new Set([...(d.approved || []), ...addR])].sort(), addE = all ? q.emails : q.emails.filter(x => (want.emails || []).includes(x));
      const okEmails = [...new Set([...(d.okEmails || []), ...addE])].sort(), usePin = all && q.pin && d.waitPin && !approved.length;
      const plain = roles(d.role).filter(x => !POWER.test(x) && x !== 'member');
      const leftR = q.roles.filter(x => !addR.includes(x)), leftE = q.emails.filter(x => !okEmails.includes(x));
      t.update(r, { joined: true, approved, okEmails, emails: okEmails, ...(usePin ? { pin: Object.assign({}, d.waitPin, { exp: Date.now() + TEMP_MS }) } : {}), ...(all || approved.length ? { waitPin: null } : {}), role: [...approved, ...plain].sort().join(', ') || 'member', denied: '', at: Date.now() });
      const leftP = !all && !approved.length && d.waitPin ? d.waitPin.setAt : 0, left = { join: false, roles: leftR, emails: leftE, pin: leftP };
      if (leftR.length || leftE.length || leftP) t.update(c, { join: false, pin: !!leftP, roles: leftR, emails: leftE, key: askKey(left) }); else t.delete(c);
      out = { ok: true, what: 'approved', mark: usePin ? 'Temporary' : d.pin ? 'Set' : 'Needs PIN', added: [...(q.join ? ['new member'] : []), ...addR, ...addE.map(() => 'new sign-in email'), ...(usePin ? ['temporary PIN'] : [])] };
    });
    if (out.ok) { await tellRoles(); if (opt.markSheet) opt.markSheet({ [unit]: out.mark }).catch(() => {}); }
    if (out.ok && out.added.length) await log(by, unit, 'approved ' + out.added.join(', '));
    return out;
  }
  async function deny(unit, key, by) {
    const c = db().collection('roleChecks').doc(unit), k = await c.get();
    if (!k.exists) return { ok: false, gone: true, error: 'Someone already answered this one' };
    if (k.data().key !== key) return { ok: false, error: 'The sheet changed again. Look at the card once more' };
    const q = k.data();
    await col().doc(unit).set({ denied: askKey(q.join || q.roles.length || q.emails.length ? { join: q.join, roles: q.roles, emails: q.emails } : null), waitPin: null, at: Date.now() }, { merge: true }); await c.delete();
    await log(by, unit, 'NOT approved: ' + [...(q.join ? ['new member'] : []), ...q.roles, ...q.emails.map(() => 'new sign-in email'), ...(q.pin ? ['temporary PIN'] : [])].join(', '));
    return { ok: true, what: 'not approved' };
  }
  // The number went to a new person (admin answered the name card): old PIN, Face ID and approvals end.
  // A PIN set after the name changed already belongs to the new person.
  async function resetPerson(unit, since) { if (!(await on())) return; await dropPasskeys(unit); const r = col().doc(unit), s = await r.get(); const p = s.exists && s.data().pin; if (s.exists) await r.update({ pin: p && since && p.setAt > since ? p : null, waitPin: null, approved: [], okEmails: [], emails: [], denied: '', cutAt: Date.now(), at: Date.now() }); await sync().catch(() => {}); await tellCuts(); }

  // Actions that need a signed-in admin (token checked live, so a signed-out admin can't use an old one).
  async function adminAction(b, res) {
    let w; try { w = await admin.auth().verifyIdToken(String(b.authToken || ''), true); } catch (e) { res.status(401).json({ ok: false, error: 'Sign in again' }); return; }
    const me = norm(w.unit), mine = me ? await get(me) : null;
    if (w.authorized !== true || !/admin/.test(String(w.role || '').toLowerCase()) || !mine || !/admin/.test(mine.role)) { res.status(403).json({ ok: false, error: 'Admins only' }); return; }
    const unit = norm(b.unit); if (!/^[A-Z0-9]{1,8}$/.test(unit)) { res.status(400).json({ ok: false, error: 'bad request' }); return; }
    if (b.action === 'roleAnswer') { const r = b.answer === 'yes' ? await approve(unit, { key: String(b.seen) }, me) : b.answer === 'no' ? await deny(unit, String(b.seen), me) : { ok: false, error: 'bad request' }; res.status(r.ok ? 200 : 409).json(r); return; }
    if (b.action === 'adminPin') {                                           // new temporary PIN, shown once
      if (!(await get(unit))) { await sync(); const c = await db().collection('roleChecks').doc(unit).get(); if (c.exists && c.data().join) await approve(unit, { roles: [], emails: [] }, me); }   // an admin giving a PIN = yes to this person
      const pin = b.newPin ? String(b.newPin).trim() : randomPin(), bad = pinProblem(pin); if (bad) { res.json({ ok: false, error: bad }); return; }
      const ok = await setPin(unit, pin, { temp: true, exp: Date.now() + TEMP_MS, by: me });
      if (ok) await log(me, unit, 'new temporary PIN');
      res.json(ok ? { ok: true, newPin: pin } : { ok: false, error: 'Member not found on the sheet' }); return;
    }
    if (b.action === 'adminSaved') {                                         // an admin saved this member in the app: that IS the approval
      await sync(); const want = { roles: power(b.role), emails: String(b.email || '').toLowerCase().split(/[\s,;]+/).filter(Boolean) };
      const c = await db().collection('roleChecks').doc(unit).get(); if (c.exists) await approve(unit, want, me);
      res.json({ ok: true }); return;
    }
    res.status(400).json({ ok: false, error: 'unknown action' });
  }
  return { on, sync, syncSoon, byUnit, byEmail, byPin, setPin, adminAction, resetPerson, pinProblem, cfg, forget: () => { _mode = null; _syncAt = 0; } };
};
Object.assign(module.exports, { settle, askKey, weak, pinProblem, randomPin, power });
