// ── Name changes on the member sheet → ask an admin (owner, Dec 17 2026) ─────────────────────
// Stats are counted by BC number. So when the name on a number changes, or a number that somebody
// had before (even years ago) is given out again, somebody has to say: same person, or a new one?
//   renamed  the name on a number changed            Same person | New person
//   reused   a number from the Hall of Fame is back  Same person | New person
//   removed  the number is gone from the sheet       Keep in stats | Move to Hall of Fame
// Nothing in the stats moves until an admin answers. The first answer wins.
//
// Firestore:
//   nameChecks/{unit}           open questions (admins read; only this server writes)
//   serverState/nameHolders     { names: {unit: name}, gone: {unit: true} } last settled holder
//   serverState/nameArchive_*   full yearly numbers of people moved to the Hall of Fame
//   serverState/nameUndo_*      copies of the stats records from before each change
//   statsHistory/meta           holderFrom: {unit: ms} calls before this belong to the old holder
//                               nameAliases: {unit: [old spellings]}
const MAX_NEW_PER_RUN = 10;   // more than this at once = the sheet looks wrong, ask nobody

const keyOf = s => String(s || '').toLowerCase().replace(/[^a-zÀ-ɏ֐-׿]/g, '');
const clean = s => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 60);

// Pure: what should be open now. roster = {unit: name} ('' = number listed with no name).
//   state  = { names, gone }   hof = [{bc,name,calls,observed,from,to}]   stats = {unit:{name}}
//   open   = {unit: {kind, oldName, newName}}
function planChecks(roster, state, hof, stats, open) {
  const names = Object.assign({}, state.names), gone = Object.assign({}, state.gone);
  const want = {};
  const units = new Set([...Object.keys(roster), ...Object.keys(names), ...Object.keys(open)]);
  for (const u of units) {
    const now = clean(roster[u]), held = clean(names[u]);
    if (!now) {                                             // number empty or gone from the sheet
      if (held && !gone[u]) want[u] = { kind: 'removed', oldName: held, newName: '' };
      continue;
    }
    if (held) {
      if (keyOf(held) === keyOf(now)) { names[u] = now; delete gone[u]; }   // same (or only spaces / capitals)
      else want[u] = { kind: 'renamed', oldName: held, newName: now };
      continue;
    }
    // Nobody settled on this number yet: did anybody have it before?
    const st = stats[u], past = hof.filter(h => String(h.bc) === u).sort((a, b) => (b.to || 0) - (a.to || 0))[0];
    if (st && keyOf(st.name) !== keyOf(now)) want[u] = { kind: 'renamed', oldName: clean(st.name), newName: now };
    else if (!st && past) want[u] = { kind: 'reused', oldName: clean(past.name), newName: now, calls: past.calls || 0, from: past.from || 0, to: past.to || 0 };
    else names[u] = now;                                    // brand-new number
  }
  return { want, names, gone };
}

const bcOf = u => (/^\d+$/.test(u) ? Number(u) : u);
// The old holder's app calls: same rules as the app (_statCallForMember / _statKind).
function liveCounts(calls, unit, fromMs, toMs, norm) {
  let p = 0, o = 0; const years = {};
  for (const c of calls) {
    if (!c || c.isTest || c.status === 'draft') continue;
    const at = c.createdAt || 0; if (at < fromMs || at >= toMs) continue;
    for (const r of (c.responders || [])) {
      if (norm(r && r.unit) !== unit) continue;
      const k = (r.isObserver || r.observerOnly) ? 'o' : 'p';
      const ny = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: 'numeric' }).formatToParts(new Date(at));
      const y = ny.find(x => x.type === 'year').value, m = String(Number(ny.find(x => x.type === 'month').value));
      const Y = years[y] = years[y] || { months: {}, total: { p: 0, b: 0, o: 0 } };
      const M = Y.months[m] = Y.months[m] || { p: 0, b: 0, o: 0 };
      M[k]++; Y.total[k]++; if (k === 'o') o++; else p++;
      break;
    }
  }
  return { p, o, years };
}
function addYears(a, b) {
  const out = JSON.parse(JSON.stringify(a || {}));
  for (const [y, d] of Object.entries(b || {})) {
    const Y = out[y] = out[y] || { months: {}, total: { p: 0, b: 0, o: 0 } };
    Y.months = Y.months || {}; Y.total = Y.total || { p: 0, b: 0, o: 0 };
    for (const k of ['p', 'b', 'o']) Y.total[k] = (Y.total[k] || 0) + ((d.total || {})[k] || 0);
    for (const [m, v] of Object.entries(d.months || {})) {
      const M = Y.months[m] = Y.months[m] || { p: 0, b: 0, o: 0 };
      for (const k of ['p', 'b', 'o']) M[k] = (M[k] || 0) + (v[k] || 0);
    }
  }
  return out;
}

// Pure: the new stats records after an answer. s = { members, perf, hof, meta, archive }
function applyAnswer(check, answer, s, calls, norm) {
  const u = check.unit, members = Object.assign({}, s.members), perf = Object.assign({}, s.perf);
  let hof = s.hof.slice(), archive = null;
  const meta = { holderFrom: Object.assign({}, s.meta.holderFrom), nameAliases: Object.assign({}, s.meta.nameAliases) };
  const alias = n => { const l = (meta.nameAliases[u] || []).filter(x => keyOf(x) !== keyOf(n)); if (n) l.push(n); meta.nameAliases[u] = l.slice(-8); };

  if (answer === 'same') {
    if (check.kind === 'reused') {
      const i = hof.map((h, k) => ({ h, k })).filter(x => String(x.h.bc) === u).sort((a, b) => (b.h.to || 0) - (a.h.to || 0))[0];
      if (i) {
        const y = String(i.h.to || new Date(check.at).getFullYear());
        const years = (s.archive && s.archive.years) || { [y]: { months: {}, total: { p: i.h.calls || 0, b: 0, o: i.h.observed || 0 } } };
        members[u] = { bc: bcOf(u), name: check.newName, years };
        if (s.archive && s.archive.perf) perf[u] = Object.assign({}, s.archive.perf, { name: check.newName });
        hof.splice(i.k, 1);
      }
    } else if (check.kind !== 'removed') {
      if (members[u]) members[u] = Object.assign({}, members[u], { name: check.newName });
      if (perf[u]) perf[u] = Object.assign({}, perf[u], { name: check.newName });
    }
    if (check.kind !== 'removed') alias(check.oldName);
    return { members, perf, hof, meta, archive };
  }

  // New person, or a removed member moving to the Hall of Fame
  if (check.kind !== 'reused') {
    const from = Math.max(Number(s.meta.liveFrom) || 0, Number(meta.holderFrom[u]) || 0);
    const live = liveCounts(calls, u, from, check.at, norm);
    const years = addYears((members[u] || {}).years, live.years);
    let n = 0, o = 0; const ys = [];
    for (const [y, d] of Object.entries(years)) {
      const t = d.total || {}, sum = (t.p || 0) + (t.b || 0) + (t.o || 0);
      n += (t.p || 0) + (t.b || 0); o += t.o || 0; if (sum) ys.push(Number(y));
    }
    if (n + o > 0) {
      hof.push({ bc: bcOf(u), name: check.oldName, calls: n, observed: o, from: Math.min(...ys), to: Math.max(...ys) });
      archive = { unit: u, name: check.oldName, years, perf: perf[u] || null, at: check.at };
    }
    delete members[u]; delete perf[u];
  }
  meta.holderFrom[u] = check.at;
  delete meta.nameAliases[u];
  return { members, perf, hof, meta, archive };
}

module.exports = function nameCheck(admin, norm, hooks) {
  const db = () => admin.firestore();
  const J = (snap, dflt) => { try { return snap.exists && snap.data().json ? JSON.parse(snap.data().json) : dflt; } catch (e) { return null; } };

  async function notifyAdmins(title, body) {
    const snap = await db().collection('pushTokens').get(), ids = [];
    snap.forEach(d => { if (/admin/.test(String((d.data() || {}).role || '').toLowerCase())) ids.push(d.id); });
    let sent = 0; const link = '/cobc-dispatch/?page=more', now = Date.now();
    await Promise.all(ids.map(async (token, i) => {
      try {
        await admin.messaging().send({ token,
          data: { title, body, url: link, urgent: 'false', callId: '', tag: 'cobc-name-' + now + '-' + i },
          android: { priority: 'high', notification: { title, body, channelId: 'cobc_alerts', icon: 'ic_stat_cobc', color: '#D4A93A', sound: 'default', visibility: 'public' } },
          webpush: { headers: { Urgency: 'high' } } });
        sent++;
      } catch (e) { console.warn('nameCheck: alert failed', e.code || e.message); }
    }));
    return sent;
  }

  // Every hour, with the member list that was just read from the sheet.
  async function run(roster, opt) {
    const hRef = db().collection('serverState').doc('nameHolders'), sh = db().collection('statsHistory');
    const [hs, ms, fs, qs] = await Promise.all([hRef.get(), sh.doc('members').get(), sh.doc('hallOfFame').get(), db().collection('nameChecks').get()]);
    const stats = J(ms, {}), hof = J(fs, []);
    if (!stats || !hof) { console.error('nameCheck: stats records unreadable, skipping'); return { skipped: true }; }
    const open = {}; qs.forEach(d => { open[d.id] = d.data(); });
    let state = hs.exists ? hs.data() : null;
    if (!state) {
      // First run: whoever is on the sheet today is settled, except numbers that only have a past holder.
      state = { names: {}, gone: {} };
      for (const [u, n] of Object.entries(roster)) if (clean(n) && (stats[u] || !hof.some(h => String(h.bc) === u))) state.names[u] = clean(n);
    }
    const plan = planChecks(roster, { names: state.names || {}, gone: state.gone || {} }, hof, stats, open);
    const fresh = Object.keys(plan.want).filter(u => { const o = open[u], w = plan.want[u]; return !o || o.kind !== w.kind || keyOf(o.newName) !== keyOf(w.newName); });
    if (fresh.length > MAX_NEW_PER_RUN) { console.error('nameCheck: ' + fresh.length + ' changes at once, sheet looks wrong, asking nobody'); return { skipped: true, many: fresh.length }; }
    const now = Date.now();
    for (const u of fresh) await db().collection('nameChecks').doc(u).set(Object.assign({ unit: u, at: (open[u] && open[u].at) || now, alerted: false }, plan.want[u]));
    for (const u of Object.keys(open)) if (!plan.want[u]) await db().collection('nameChecks').doc(u).delete();   // put back on the sheet
    await hRef.set({ names: plan.names, gone: plan.gone, at: now });
    // Not urgent: no alerts from 10 PM to 8 AM. Those go out with the first check after 8 AM.
    const hour = (opt && opt.hour) != null ? opt.hour : Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(now)));
    const tell = (hour >= 8 && hour < 22) ? Object.keys(plan.want).filter(u => fresh.includes(u) || (open[u] && open[u].alerted === false)) : [];
    let sent = 0;
    if (tell.length === 1) {
      const u = tell[0], w = plan.want[u];
      sent = w.kind === 'removed' ? await notifyAdmins('👤 BC-' + u + ' removed from the sheet', (w.oldName || 'Former member') + '. Keep in stats or move to Hall of Fame?')
        : await notifyAdmins(w.kind === 'reused' ? '👤 BC-' + u + ' given out again' : '👤 BC-' + u + ' name changed', (w.oldName || 'Former member') + ' → ' + w.newName + '. Same person or new?');
    } else if (tell.length) sent = await notifyAdmins('👤 ' + tell.length + ' member changes to check', 'BC-' + tell.join(', BC-') + '. Open Admin to answer.');
    for (const u of tell) await db().collection('nameChecks').doc(u).set({ alerted: true }, { merge: true });
    console.log('nameCheck: new=' + (fresh.join(',') || 'none') + ' open=' + Object.keys(plan.want).length + ' alerted=' + sent);
    return { fresh, open: Object.keys(plan.want), sent };
  }

  // An admin's answer. All records change together or not at all.
  async function answer(unit, ans, seenKey, by) {
    const cRef = db().collection('nameChecks').doc(unit), sh = db().collection('statsHistory'), st = db().collection('serverState');
    const hRef = st.doc('nameHolders'), R = ['members', 'perf', 'hallOfFame', 'meta'].map(x => sh.doc(x));
    const calls = (await db().collection('calls').select('createdAt', 'status', 'isTest', 'responders').get()).docs.map(d => d.data());
    return db().runTransaction(async t => {
      const [c, h, aSnap, ...ss] = await t.getAll(cRef, hRef, st.doc('nameArchive_' + unit), ...R);
      if (!c.exists) return { ok: false, gone: true, error: 'Someone already answered this one' };
      const check = c.data();
      if (String(seenKey) !== check.kind + '|' + keyOf(check.newName)) return { ok: false, changed: true, error: 'The sheet changed again. Look at the card once more' };
      const s = { members: J(ss[0], {}), perf: J(ss[1], {}), hof: J(ss[2], []), meta: ss[3].exists ? ss[3].data() : {}, archive: aSnap.exists ? JSON.parse(aSnap.data().json) : null };
      if (!s.members || !s.perf || !s.hof) return { ok: false, error: 'Stats records could not be read. Nothing was changed' };
      const r = applyAnswer(check, ans, s, calls, norm), now = Date.now();
      const undo = { at: now, by, unit, answer: ans, check, members: JSON.stringify(s.members[unit] || null), perf: JSON.stringify(s.perf[unit] || null), hof: JSON.stringify(s.hof),
        holderFrom: (s.meta.holderFrom || {})[unit] || 0, aliases: (s.meta.nameAliases || {})[unit] || [] };
      t.set(st.doc('nameUndo_' + unit + '_' + now), undo);
      const put = (ref, v) => t.set(ref, { json: JSON.stringify(v), updatedAt: now, by: 'BC-' + by }, { merge: true });
      put(R[0], r.members); put(R[1], r.perf); put(R[2], r.hof);
      t.set(R[3], { holderFrom: r.meta.holderFrom, nameAliases: r.meta.nameAliases, updatedAt: now }, { mergeFields: ['holderFrom', 'nameAliases', 'updatedAt'] });
      if (r.archive) t.set(st.doc('nameArchive_' + unit), { json: JSON.stringify(r.archive), at: now });
      const hd = h.exists ? h.data() : { names: {}, gone: {} }, names = Object.assign({}, hd.names), gone = Object.assign({}, hd.gone);
      if (check.kind === 'removed') { if (ans === 'same') gone[unit] = true; else { delete names[unit]; delete gone[unit]; } }
      else { names[unit] = check.newName; delete gone[unit]; }
      t.set(hRef, { names, gone, at: now });
      t.delete(cRef);
      const what = check.kind === 'removed' ? (ans === 'same' ? 'kept in stats' : 'moved to Hall of Fame') : (ans === 'same' ? 'same person' : 'new person');
      t.set(db().collection('auditLog').doc(), { ts: now, by: 'BC-' + by, action: 'member name check', detail: 'BC-' + unit + ': ' + (check.oldName || 'Former member') + (check.newName ? ' → ' + check.newName : ' (removed)') + ': ' + what });
      return { ok: true, what, at: check.at };
    });
  }

  async function http(req, res) {
    if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
    const b = (req.body && typeof req.body === 'object') ? req.body : {};
    let who; try { who = await admin.auth().verifyIdToken(String(b.authToken || ''), true); } catch (e) { res.status(401).json({ ok: false, error: 'Sign in again' }); return; }
    if (who.authorized !== true || !/admin/.test(String(who.role || '').toLowerCase())) { res.status(403).json({ ok: false, error: 'Admins only' }); return; }
    const unit = norm(b.unit); if (!/^[A-Z0-9]{1,8}$/.test(unit) || !['same', 'new'].includes(b.answer)) { res.status(400).json({ ok: false, error: 'bad request' }); return; }
    try { const r = await answer(unit, b.answer, b.seen, norm(who.unit)); if (r.ok && b.answer === 'new' && hooks && hooks.newPerson) { try { await hooks.newPerson(unit, r.at); } catch (e) { console.error('newPerson', e); } } res.status(r.ok ? 200 : 409).json(r); }
    catch (e) { console.error('answerNameCheck', e); res.status(500).json({ ok: false, error: 'Could not save. Nothing was changed' }); }
  }
  return { run, answer, http, notifyAdmins };
};
module.exports.planChecks = planChecks;
module.exports.applyAnswer = applyAnswer;
module.exports.keyOf = keyOf;
