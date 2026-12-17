// ── What a member's phone gets for My Stats and the group charts (Dec 17 2026) ───────────────
// Members can't read finished calls, other members' stats or the logs. This sends only:
//   • their own numbers (years, timing, rank) and the calls they were on
//   • every other finished call with nothing in it but when, what kind, which town (for the charts)
// Dispatchers read calls themselves, so they get only the first part.
// A compact copy of finished calls is kept in serverState/feed_<quarter> and topped up (a few reads each time).
const COVERED = Date.UTC(2026, 11, 17, 5);            // before this the numbers come from the stats website
const STALE = 2 * 60000;
module.exports = function myStats(admin, norm) {
  const db = () => admin.firestore(), st = () => db().collection('serverState');
  const J = (s, d) => { try { return s.exists && s.data().json ? JSON.parse(s.data().json) : d; } catch (e) { return d; } };
  const qKey = ms => { const d = new Date(ms); return d.getUTCFullYear() + 'Q' + (Math.floor(d.getUTCMonth() / 3) + 1); };
  const year = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric' }).format(new Date(ms));
  const shrink = (id, c) => ({ i: id, n: c.callNum || 0, a: Number(c.createdAt) || 0, e: Number(c.completedAt) || 0, x: Number(c.cancelledAt) || 0, s: String(c.status || ''), t: String(c.type || '').slice(0, 60), w: String(c.town || '').slice(0, 40), z: c.isTest ? 1 : 0,
    d: norm(c.dispatcher || c.createdBy), r: (Array.isArray(c.responders) ? c.responders : []).filter(r => r && r.unit).map(r => [norm(r.unit), String(r.name || '').slice(0, 40), (r.isObserver || r.observerOnly) ? 1 : 0]) });
  let mem = null, memAt = 0, busy = null;
  async function feed() {
    if (mem && Date.now() - memAt < STALE) return mem;
    if (busy) return busy;
    busy = (async () => {
      const idx = await st().doc('feedIndex').get(), ix = idx.exists ? idx.data() : { checkedAt: 0, quarters: [] };
      const now = Date.now(), by = new Map(), q = {};
      const qs = await Promise.all((ix.quarters || []).map(k => st().doc('feed_' + k).get()));
      qs.forEach((d, i) => { (J(d, null) || (() => { throw new Error('feed ' + ix.quarters[i]); })()).forEach(c => by.set(c.i, c)); });
      if (now - (ix.checkedAt || 0) >= STALE) {
        const since = ix.checkedAt ? ix.checkedAt - 5 * 60000 : 0, touched = new Set(), col = db().collection('calls');
        const [a, b, g] = await Promise.all([col.where('createdAt', '>', Math.max(COVERED - 1, since)).get(), since ? col.where('updatedAt', '>', since).get() : { docs: [] },
          since ? db().collection('auditLog').where('ts', '>', since).get() : { docs: [] }]);
        for (const d of [...a.docs, ...b.docs]) { const c = shrink(d.id, d.data()); if (c.a >= COVERED) { by.set(c.i, c); touched.add(qKey(c.a)); } }
        for (const d of g.docs) { const e = d.data(); if (e.action === 'deleted' && e.callId && by.has(String(e.callId)) && !a.docs.concat(b.docs).some(x => x.id === String(e.callId))) { touched.add(qKey(by.get(String(e.callId)).a)); by.delete(String(e.callId)); } }
        for (const k of touched) q[k] = [];
        for (const c of by.values()) { const k = qKey(c.a); if (q[k]) q[k].push(c); }
        for (const k of touched) await st().doc('feed_' + k).set({ json: JSON.stringify(q[k]), at: now });
        await st().doc('feedIndex').set({ checkedAt: now, quarters: [...new Set([...(ix.quarters || []), ...touched])].sort() });
      }
      mem = [...by.values()]; memAt = now; return mem;
    })().finally(() => { busy = null; });
    return busy;
  }
  let recs = null, recAt = 0;
  async function records() {
    if (recs && Date.now() - recAt < 10 * 60000) return recs;
    const [m, p, h, meta] = await db().getAll(...['members', 'perf', 'histPeople', 'meta'].map(x => db().collection('statsHistory').doc(x)));
    recs = { members: J(m, {}), perf: J(p, {}), people: J(h, {}), meta: meta.exists ? meta.data() : {} }; recAt = Date.now(); return recs;
  }
  async function get(unit, role, name) {
    const [calls, R] = await Promise.all([feed(), records()]), u = norm(unit), liveFrom = Math.max(COVERED, Number(R.meta.liveFrom) || 0), hold = R.meta.holderFrom || {};
    const staff = /admin|dispatch|search supervisor/.test(role), mine = (c, x) => x[0] === u && c.a >= (Number(hold[u]) || 0);
    const count = {}, act = { all: new Set() };
    const on = (y, w) => { (act[y] = act[y] || new Set()).add(w); act.all.add(w); };
    for (const [w, m] of Object.entries(R.members)) { let n = 0; for (const [y, d] of Object.entries(m.years || {})) { const t = d.total || {}, k = (t.p || 0) + (t.b || 0) + (t.o || 0); n += k; if (k) on(y, w); } count[w] = n; }
    const out = [];
    for (const c of calls) {
      if (c.z || c.a < liveFrom || c.s === 'draft') continue;
      const done = c.s === 'done' || c.s === 'cancelled';
      if (done || c.s === 'active') for (const x of c.r) if (/^\d+$/.test(x[0]) && c.a >= (Number(hold[x[0]]) || 0)) { count[x[0]] = (count[x[0]] || 0) + 1; on(year(c.e || c.a), x[0]); }
      if (!done || staff) continue;
      const me = c.r.some(x => mine(c, x)), o = { id: 'h' + out.length, createdAt: c.a, status: c.s, type: c.t.startsWith('other:') && !me ? 'other' : c.t, town: c.w, responders: [] };
      if (c.e) o.completedAt = c.e; if (c.x) o.cancelledAt = c.x;
      if (me) { o.id = c.i; o.callNum = c.n; o.responders = c.r.map(x => ({ unit: 'BC-' + x[0], name: x[1], ...(x[2] ? { isObserver: true } : {}) })); }
      else if (c.r.length) o.responders = [{ unit: '' }];
      if (c.d && c.d === u) o.createdBy = u;
      out.push(o);
    }
    const mineN = count[u] || 0, rank = mineN ? 1 + Object.values(count).filter(n => n > mineN).length : 0;
    // Dispatch numbers from the old years are kept by name.
    const parts = String(name || '').toLowerCase().split(/\s+/).filter(Boolean), first = parts[0] || '', last = parts.length > 1 ? parts[parts.length - 1] : '', disp = [];
    if (/admin|dispatch/.test(role) && first) for (const [y, d] of Object.entries(R.people)) { const f = (d.top_disp || []).find(([n]) => { const l = String(n).toLowerCase(); return last ? (l.includes(last) && l.includes(first)) || l === first || l === last : l === first; }); if (f) disp.push([y, f[1]]); }
    return { ok: true, me: R.members[u] || null, perf: R.perf[u] || null, rank: rank <= 25 ? rank : 0, active: Object.fromEntries(Object.entries(act).map(([k, v]) => [k, v.size])), liveFrom: Number(R.meta.liveFrom) || 0, holderFrom: staff ? hold : hold[u] ? { [u]: hold[u] } : {}, disp, calls: out };
  }
  return { get, forget: () => { mem = null; recs = null; } };
};
