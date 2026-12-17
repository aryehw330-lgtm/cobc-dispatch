// ── Chaverim Interstate API (Dec 2026) ───────────────────────────────────────────────────────
// Guide: Interstate Chaverim External API Integration Guide v2.4.
//   app → this server → Interstate. The key never reaches a phone, the code or the logs.
//
//   interstate          (staff, from the app)  send / covered / dismiss / lookup / mode
//   interstateCallback  (Interstate → us)      accepted / rejected / covered / closed, signed (HMAC)
//   nag()               (every minute)         nobody accepted within 5 minutes; a shift changed while a call still needs us
//
// Firestore: config/interstate {mode:'on'|'off'}  staff read, only this server writes. Off = the app uses WhatsApp, as before.
//            serverState/interstateUse (limits) and serverState/coverageMap (our saved map): no app user can read them.
//            interstateCalls/{ref}                staff read, only this server writes. ref = our Idempotency-Key.
//
// Every record is saved BEFORE anything is sent, and a retry repeats the same key and the same body, so one
// call can't turn into two on their side. States: sending → received → accepted → covered → closed,
// or rejected; failed = they did not take it; unsure = no clear answer (trying again is safe).
const crypto = require('crypto');

const ORG_NAME = 'Chaverim of Bergen County';   // must match the name registered in their Developer Portal
const PHONE = '845-425-4357', NAG_MS = 5 * 60 * 1000, LOOKUP_KEEP_MS = 10 * 60 * 1000, SAME_CALL_MS = 10 * 60 * 1000, STUCK_MS = 60 * 1000;
const MAX_PER_PERSON_HOUR = 20, MAX_PER_HOUR = 60;
// Every request, counted in the database so it holds on every server copy: [one person in 10 minutes, one person a day, everybody a day].
// send = anything that writes to Interstate, retries included. area = our own saved map, one spot at a time.
const LIMITS = { send: [25, 120, 400], lookup: [20, 100, 300], area: [30, 150, 500] };
const RETRY_WAIT_MS = 2000, MAX_TRIES = 10, REPLAY_MS = 7 * 86400000;
const RANK = { failed: 0, unsure: 0, sending: 0, received: 1, accepted: 2, rejected: 3, covered: 4, closed: 5 };
const LIVE = ['sending', 'unsure', 'received', 'accepted', 'covered'];

const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, n);
const line = (v, n) => clean(v, n).replace(/\s+/g, ' ');
const digits = v => String(v || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const num = (v, max) => { if (v === '' || v == null || typeof v === 'boolean') return null; const n = Number(v); return Number.isFinite(n) && Math.abs(n) <= max ? n : null; };

// What we send for a new call. They have no field for the caller's name, notes or urgent, so those travel
// inside "nature"; when they tell us a better place, this is the only function to change.
function callBody(c) {
  const nature = [c.urgent ? 'URGENT: ' + c.nature : c.nature, c.caller ? 'Caller: ' + c.caller : '', c.notes ? 'Notes: ' + c.notes : ''].filter(Boolean).join(' | ');
  const b = { event_type: 'new_call', organization_name: ORG_NAME, phone_number: c.phone, nature, vehicle_make: c.make, vehicle_model: c.model, vehicle_color: c.color,
    address: c.address, google_maps_link: c.lat != null && c.lng != null ? 'https://maps.google.com/?q=' + c.lat + ',' + c.lng : '' };
  Object.keys(b).forEach(k => { if (!b[k]) delete b[k]; });
  return b;
}
function readCall(x) {
  x = x && typeof x === 'object' ? x : {};
  const lat = num(x.lat, 90), lng = num(x.lng, 180), both = lat != null && lng != null;
  return { callId: /^[\w-]{1,60}$/.test(String(x.callId || '')) ? String(x.callId) : '', callNum: line(x.callNum, 12), nature: line(x.nature, 120), address: line(x.address, 300),
    phone: line(x.phone, 30), caller: line(x.caller, 80), notes: line(x.notes, 600), urgent: x.urgent === true,
    make: line(x.make, 40), model: line([x.year, x.model].filter(Boolean).join(' '), 60), color: line(x.color, 30), lat: both ? lat : null, lng: both ? lng : null };
}
// What one callback does to a record. Late or repeated ones never move a call backwards.
function applyEvent(rec, ev) {
  const d = ev.data || {}, t = ev.event_type, up = {}, when = v => { const n = Date.parse(v); return Number.isFinite(n) ? n : Date.now(); };
  const go = s => { if (RANK[s] > (RANK[rec.state] || 0)) up.state = s; };
  if (d.internal_call_id != null) up.internalId = line(d.internal_call_id, 80);
  if (t === 'accepted') { up.acceptedAt = when(d.accepted_at); if (rec.state === 'rejected' && up.acceptedAt > (rec.rejectedAt || 0)) { up.state = 'accepted'; up.reason = ''; } else go('accepted'); }   // they changed their mind
  else if (t === 'rejected') { up.rejectedAt = when(d.rejected_at); up.reason = line(d.rejection_reason, 200); go('rejected'); }
  else if (t === 'covered') { up.coveredAt = when(d.covered_at); up.coveredBy = line(d.covered_by, 120); up.coveredPhone = line(d.covered_by_phone, 30); go('covered'); }
  else if (t === 'closed') { up.closedAt = when(d.closed_at); go('closed'); }
  else return null;
  if (!rec.submissionId && d.staging_submission_id) up.submissionId = line(d.staging_submission_id, 80);
  return up;
}
// BC numbers on duty at this moment (New York time): Primary + Secondary of the shift, fill-ins first. Same rules as the
// app (_onDutyDispatchUnits): a schedule day runs 7 AM to 7 AM. OPEN / CHIEFS = nobody.
function onDuty(schedule, overrides, at) {
  const ny = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' }).formatToParts(new Date(at)).map(x => [x.type, x.value]));
  const h = Number(ny.hour), day = new Date(Date.UTC(+ny.year, +ny.month - 1, +ny.day - (h < 7 ? 1 : 0)));
  const i = h >= 7 && h < 23 ? Math.floor((h - 7) / 2) : h >= 23 || h < 3 ? 8 : 9;
  const o = overrides && overrides[day.toISOString().slice(0, 10)], row = (schedule || [])[i], slot = (o && o[i]) || (row && row.slots && row.slots[day.getUTCDay()]) || {};
  return [...new Set([slot.p, slot.s].map(n => (/BC-?(\d+)/i.exec(String(n || '')) || [])[1]).filter(Boolean).map(u => u.replace(/^0+(?=\d)/, '')))];
}
// Does somebody on our side still have to look at this one?
const stuck = (d, t) => d.state === 'sending' && t - (d.tryAt || 0) > STUCK_MS;
const needsUs = (d, t) => d.open !== false && t - d.at < 86400000 && !(d.ours && d.ours.state === 'sent') && (['received', 'rejected', 'unsure', 'failed'].includes(d.state) || stuck(d, t));
function inRing(lng, lat, g) {
  let hit = false; for (let i = 0, j = g.length - 1; i < g.length; j = i++) if ((g[i][1] > lat) !== (g[j][1] > lat) && lng < (g[j][0] - g[i][0]) * (lat - g[i][1]) / (g[j][1] - g[i][1]) + g[i][0]) hit = !hit;
  return hit;
}
function goodSignature(secret, raw, header) {
  const got = String(header || '').trim().replace(/^sha256=/i, '').toLowerCase();
  if (!secret || !raw || !/^[0-9a-f]{64}$/.test(got)) return false;
  return crypto.timingSafeEqual(crypto.createHmac('sha256', secret).update(raw).digest(), Buffer.from(got, 'hex'));
}

// opt: norm(unit), role(unit) → approved role or null when it can't be checked, key(), secret(), base, wait(ms), now()
module.exports = function interstate(admin, opt) {
  const db = () => admin.firestore(), col = () => db().collection('interstateCalls'), cfg = () => db().collection('config').doc('interstate');
  const now = () => (opt.now ? opt.now() : Date.now()), wait = opt.wait || (ms => new Promise(r => setTimeout(r, ms)));
  const isOn = async () => { const d = await cfg().get(); return d.exists && d.data().mode === 'on'; };
  const log = (who, what, detail, callId) => db().collection('auditLog').add({ ts: now(), ...(who ? { by: 'BC-' + who } : { byName: 'Chaverim Interstate' }), action: 'Interstate: ' + what, detail, callId: callId || '' }).catch(e => console.warn('interstate log', e.message));

  // ── Who is asking: a signed-in dispatcher or admin, checked live on every request ──
  async function staff(b) {
    let w; try { w = await admin.auth().verifyIdToken(String(b.authToken || ''), true); } catch (e) { return { code: 401, error: 'Sign in again' }; }
    const unit = opt.norm(w.unit); let role = String(w.role || '').toLowerCase();
    if (w.authorized !== true || !unit || !/admin|dispatch/.test(role)) return { code: 403, error: 'Dispatchers and admins only' };
    const live = await opt.role(unit);                       // the approved role right now, not only the one on the phone
    if (live !== null) { if (!/admin|dispatch/.test(String(live).toLowerCase())) return { code: 403, error: 'Dispatchers and admins only' }; role = String(live).toLowerCase(); }
    return { unit, admin: /admin/.test(role) };
  }

  // ── One request to Interstate. Never follows a redirect (the key would go along). ──
  async function ask(path, o, ms) {
    const r = await fetch(opt.base + path, { ...o, redirect: 'error', signal: AbortSignal.timeout(ms), headers: { Authorization: 'Bearer ' + opt.key(), 'Content-Type': 'application/json', ...(o.headers || {}) } });
    let j = null; try { j = JSON.parse((await r.text()).slice(0, 100000)); } catch (e) { /* not JSON */ }
    return { status: r.status, j, after: Number(r.headers.get('retry-after')) || 0 };
  }
  const NOT_SENT = /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|CERT|ERR_TLS/;
  async function post(key, body) {                            // → {ok, j} | {ok:false, sure, error}
    let maybe = false, last = '';
    for (let i = 0; i < 3; i++) {
      if (i) await wait(i * 1500);
      let r; try { r = await ask('/api/v1/external/calls', { method: 'POST', headers: { 'Idempotency-Key': key }, body: JSON.stringify(body) }, 10000); }
      catch (e) { const c = String((e.cause && (e.cause.code || e.cause.message)) || e.name || e.message); if (!NOT_SENT.test(c)) maybe = true; last = c; continue; }
      const id = r.j && r.j.meta && r.j.meta.request_id; last = 'HTTP ' + r.status + (id ? ' ' + line(id, 80) : '');
      if (r.status >= 200 && r.status < 300 && r.j && r.j.success !== false && r.j.data) return { ok: true, status: r.status, j: r.j };
      if (r.status === 429) { if (r.after > 5) { return { ok: false, sure: !maybe, error: 'Interstate is busy right now', last }; } await wait((r.after || 1) * 1000); continue; }
      if (r.status === 401 || r.status === 403) return { ok: false, sure: !maybe, error: 'Interstate did not accept our key', keyProblem: true, last };
      if (r.status === 409) return { ok: false, sure: false, error: 'Interstate already has this one with different details', last };
      if (r.status >= 400 && r.status < 500) return { ok: false, sure: !maybe, error: 'Interstate did not accept the details' + (r.j && (r.j.message || (r.j.error && r.j.error.message)) ? ': ' + line(r.j.message || r.j.error.message, 140) : ''), last };
      maybe = true;                                           // 5xx or an answer we can't read: they may have it
    }
    return { ok: false, sure: !maybe, error: maybe ? 'No clear answer from Interstate' : 'Interstate can’t be reached', last };
  }

  // ── Limits. Over the limit = refused, and admins are told (at most once an hour per person). ──
  async function spend(who, kind) {
    const doc = db().doc('serverState/interstateUse'), t0 = now(), [short, day, all] = LIMITS[kind];
    const r = await db().runTransaction(async t => {
      const d = (await t.get(doc)).data() || {}, list = (d[kind] || []).filter(x => t0 - x.t < 86400000), mine = list.filter(x => x.u === who.unit);
      if (mine.filter(x => t0 - x.t < 600000).length < short && mine.length < day && list.length < all) { t.set(doc, { [kind]: [...list, { u: who.unit, t: t0 }] }, { merge: true }); return { ok: true }; }
      const told = d.told || {}, first = !(t0 - (told[who.unit] || 0) < 3600000); if (first) t.set(doc, { told: { [who.unit]: t0 } }, { merge: true });
      return { first };
    });
    if (r.ok) return null;
    console.warn('interstate: limit ' + kind + ' BC-' + who.unit);
    if (r.first) { await log(who.unit, 'limit reached', 'Too many requests (' + kind + ')'); try { await tell((u, role) => /admin/.test(role), '⚠️ Too many Interstate requests', 'BC-' + who.unit + ' reached the limit. If that isn’t expected, check with them.', 'cobc-is-limit-' + who.unit); } catch (e) { console.error('interstate alert', e); } }
    return { code: 429, error: 'Too many requests. Wait a few minutes' };
  }

  // ── Send a call ──
  async function send(who, b) {
    const ref = String(b.ref || ''); if (!/^cobc-[a-z0-9-]{8,60}$/.test(ref)) return { code: 400, error: 'bad request' };
    if (!(await isOn())) return { code: 409, off: true, error: 'The Interstate connection is off' };
    const over = await spend(who, 'send'); if (over) return over;
    const c = readCall(b.call), doc = col().doc(ref), t0 = now(), duty = await dutyNow();
    const step = await db().runTransaction(async t => {
      const s = await t.get(doc);
      if (s.exists) {                                         // the same tap again, or Try again
        const d = s.data();
        if (!['failed', 'unsure'].includes(d.state) && !stuck(d, t0)) return { done: d };
        if (t0 - (d.answeredAt || 0) < RETRY_WAIT_MS) return { wait: d };          // a second tap right after the answer
        if ((d.tries || 0) >= MAX_TRIES) return { code: 429, error: 'Tried ' + MAX_TRIES + ' times. Please call Interstate' };
        t.update(doc, { state: 'sending', tryAt: t0, open: true, watch: true, tries: (d.tries || 0) + 1 }); return { body: d.body, c: d.call };
      }
      if (!c.nature) return { code: 400, error: 'Choose a call type first' };
      if (!c.address && c.lat == null) return { code: 400, error: 'Enter an address first' };
      const recent = (await t.get(col().where('at', '>=', t0 - 3600000))).docs.map(x => x.data());
      if (c.callId) {
        const k = await t.get(db().collection('calls').doc(c.callId));
        if (k.exists && k.data().isTest) return { code: 400, test: true, error: 'This is a test call, so it was not sent to Interstate' };
        const same = (await t.get(col().where('callId', '==', c.callId))).docs.map(x => x.data()).find(d => LIVE.includes(d.state));
        if (same) return { already: same };
      }
      if (b.again !== true) {
        const p = digits(c.phone), a = c.address.toLowerCase();
        const same = recent.find(d => LIVE.includes(d.state) && t0 - d.at < SAME_CALL_MS && ((p.length >= 10 && digits(d.call.phone) === p) || (a.length > 5 && String(d.call.address).toLowerCase() === a)));
        if (same) return { already: same, askAgain: true };
      }
      if (recent.length >= MAX_PER_HOUR || recent.filter(d => d.by === who.unit).length >= MAX_PER_PERSON_HOUR) return { code: 429, error: 'Too many calls sent to Interstate this hour' };
      const body = callBody(c);
      t.set(doc, { ref, callId: c.callId, callNum: c.callNum, call: c, body, by: who.unit, at: t0, tryAt: t0, tries: 1, state: 'sending', open: true, watch: true, seen: [...new Set([who.unit, ...duty])], events: [] });
      return { body, c, fresh: true };
    });
    if (step.code) return step;
    if (step.already) return { code: 409, already: true, askAgain: !!step.askAgain, ref: step.already.ref, state: step.already.state, by: step.already.by, at: step.already.at, error: 'This call was already sent to Interstate' };
    if (step.wait) return { code: 502, ok: false, ref, state: step.wait.state, error: step.wait.error || 'Wait a moment and try again' };
    if (step.done) return { ok: true, ref, state: step.done.state, apiId: step.done.apiId || '' };
    const r = await post(ref, step.body);
    const out = await db().runTransaction(async t => {
      const d = (await t.get(doc)).data(), up = { answeredAt: now(), lastAnswer: r.ok ? 'HTTP ' + r.status : r.last || '' };
      if (r.ok) {
        const x = r.j.data || {}; Object.assign(up, { submissionId: line(x.submission_id, 80), apiId: line(x.api_id, 40), requestId: line(r.j.meta && r.j.meta.request_id, 80), error: '', receivedAt: now() });
        if ((RANK[d.state] || 0) < RANK.received) up.state = 'received';   // a fast dispatcher may already have answered
      } else if ((RANK[d.state] || 0) < RANK.received) { up.state = r.sure ? 'failed' : 'unsure'; up.error = r.error; }
      t.update(doc, up); return { ...d, ...up };
    });
    const num = step.c.callNum ? 'Call #' + step.c.callNum : 'New call';
    console.log('interstate: send ' + ref + ' by BC-' + who.unit + ' → ' + out.state + ' (' + (out.lastAnswer || '') + ')');
    await log(who.unit, out.state === 'failed' ? 'not sent' : out.state === 'unsure' ? 'no clear answer' : 'call sent', num + (out.state === 'failed' || out.state === 'unsure' ? ': ' + (out.error || '') : ' sent to Interstate' + (out.apiId ? ' (' + out.apiId + ')' : '')), step.c.callId);
    const ok = RANK[out.state] >= 1;
    return { code: ok ? 200 : 502, ok, ref, state: out.state, apiId: out.apiId || '', reason: out.reason || '', keyProblem: !!r.keyProblem, error: ok ? undefined : out.error };
  }

  // ── One of ours took a call we had sent them ──
  async function covered(who, b) {
    const ref = String(b.ref || ''), unit = opt.norm(b.unit); if (!/^cobc-[a-z0-9-]{8,60}$/.test(ref) || !/^[A-Z0-9]{1,8}$/.test(unit)) return { code: 400, error: 'bad request' };
    if (!(await isOn())) return { code: 409, off: true, error: 'The Interstate connection is off' };
    const over = await spend(who, 'send'); if (over) return over;
    const doc = col().doc(ref), key = ref + '-cov-' + unit.toLowerCase(), t0 = now();
    const step = await db().runTransaction(async t => {      // only one of two taps (or two phones) gets through
      const s = await t.get(doc); if (!s.exists) return { code: 404, error: 'Call not found' };
      const d = s.data(), o = d.ours || null, old = o && o.key === key ? o : null;
      if (old && old.state === 'sent') return { ok: true, state: 'sent', winner: old.winner || '' };
      if (o && o.state === 'sending' && t0 - (o.tryAt || 0) < STUCK_MS) return { code: 409, busy: true, error: 'Already telling Interstate. One moment' };
      if (!['received', 'accepted', 'covered', 'unsure'].includes(d.state)) return { code: 409, error: 'This call is not open at Interstate' };
      if (old && t0 - (old.answeredAt || 0) < RETRY_WAIT_MS) return { code: 429, error: 'Wait a moment and try again' };
      const at = old ? old.at : t0;                           // the same key must always carry the same body
      t.update(doc, { ours: { key, unit, at, tryAt: t0, by: who.unit, state: 'sending' } }); return { d, at, go: true };
    });
    if (!step.go) return step;
    const { d, at } = step;
    const r = await post(key, { event_type: 'covered', external_reference_id: ref, covered_by: 'Chaverim of Bergen BC-' + unit, covered_at: new Date(at).toISOString() });
    const x = r.ok ? r.j.data || {} : {}, state = !r.ok ? (r.sure ? 'failed' : 'unsure') : x.matched === false ? 'unmatched' : 'sent';
    const up = { ours: { key, unit, at, answeredAt: now(), by: who.unit, state, winner: line(x.coverage_winner, 40), error: r.ok ? '' : r.error } }
    await doc.update(up); console.log('interstate: covered ' + ref + ' BC-' + unit + ' → ' + state);
    await log(who.unit, 'we took it', (d.callNum ? 'Call #' + d.callNum : 'Call') + ': told Interstate BC-' + unit + ' took it' + (state === 'sent' ? '' : ' (' + state + ')'), d.callId);
    if (state === 'sent') return { ok: true, state, winner: up.ours.winner };
    return { code: 502, state, error: state === 'unmatched' ? 'Interstate could not find this call. Please call them' : r.error };
  }

  async function dismiss(who, b) {                            // take it off the Dispatch list (or: sent by WhatsApp instead)
    const ref = String(b.ref || ''); if (!/^cobc-[a-z0-9-]{8,60}$/.test(ref)) return { code: 400, error: 'bad request' };
    const doc = col().doc(ref), s = await doc.get(); if (!s.exists) return { code: 404, error: 'Call not found' };
    await doc.update({ open: false, hiddenBy: who.unit, hiddenAt: now(), watch: false, ...(b.via === 'whatsapp' ? { via: 'whatsapp' } : {}) });
    if (b.via === 'whatsapp') await log(who.unit, 'WhatsApp', (s.data().callNum ? 'Call #' + s.data().callNum : 'Call') + ' opened in WhatsApp for Interstate', s.data().callId);
    return { ok: true };
  }

  // ── Whose area is this? Kept for 10 minutes in memory only; their answers are never saved. ──
  const seen = new Map();
  async function lookup(who, b) {
    const lat = num(b.lat, 90), lng = num(b.lng, 180); if (lat == null || lng == null) return { code: 400, error: 'bad location' };
    const k = lat.toFixed(5) + ',' + lng.toFixed(5), t = now(), hit = seen.get(k);
    if (hit && t - hit.at < LOOKUP_KEEP_MS) return hit.v;
    if (!(await isOn())) return { code: 409, off: true, error: 'The Interstate connection is off' };
    const over = await spend(who, 'lookup'); if (over) return over;
    let r; try { r = await ask('/api/v1/external/territories/lookup?latitude=' + lat.toFixed(5) + '&longitude=' + lng.toFixed(5), { method: 'GET' }, 6000); }
    catch (e) { console.warn('interstate: lookup failed', String((e.cause && e.cause.code) || e.name)); return { code: 502, down: true, error: 'Interstate can’t be reached' }; }
    const d = r.j && r.j.data; if (r.status !== 200 || !d || typeof d.matched !== 'boolean') { console.warn('interstate: lookup HTTP ' + r.status); return { code: 502, down: true, status: r.status, error: 'No answer from Interstate' }; }
    const a = d.territory || {}, v = d.matched && a.name ? { ok: true, matched: true, name: line(a.name, 120), type: line(a.type, 40).toLowerCase(), phone: line(a.phone, 30) } : { ok: true, matched: false };
    if (seen.size > 500) seen.clear(); seen.set(k, { at: t, v }); return v;
  }

  // ── Our own saved map, the backup. It stays here: the app gets the answer for one spot, never the map. Works with the switch off too. ──
  let map = null, mapAt = 0;
  async function area(who, b) {
    const lat = num(b.lat, 90), lng = num(b.lng, 180); if (lat == null || lng == null) return { code: 400, error: 'bad location' };
    const over = await spend(who, 'area'); if (over) return over;
    if (!map || now() - mapAt > 3600000) { const d = (await db().doc('serverState/coverageMap').get()).data(); map = d && d.json ? JSON.parse(d.json) : []; mapAt = now(); }
    const a = map.find(x => inRing(lng, lat, x.r)); return a ? { ok: true, matched: true, name: line(a.n, 120), phone: line(a.p, 30), ours: !!a.app } : { ok: true, matched: false };
  }

  // ── Admin switch. Turning on first asks Interstate one harmless question (a map lookup) to prove the key works. ──
  async function mode(who, b) {
    if (!who.admin) return { code: 403, error: 'Admins only' };
    const want = b.mode === 'on' ? 'on' : b.mode === 'off' ? 'off' : ''; if (!want) return { code: 400, error: 'bad request' };
    let areas = null;
    if (want === 'on') {
      if (!/^ic_/.test(opt.key() || '')) return { code: 409, error: 'The Interstate key has not been entered yet' };
      if (!opt.secret()) return { code: 409, error: 'The callback secret has not been entered yet' };
      let r; try { r = await ask('/api/v1/external/territories/lookup?latitude=40.89&longitude=-74.02', { method: 'GET' }, 8000); } catch (e) { return { code: 502, error: 'Interstate can’t be reached. Nothing was changed' }; }
      if (r.status === 401) return { code: 502, error: 'Interstate did not accept our key. Nothing was changed' };
      if (r.status !== 200 && r.status !== 403) return { code: 502, error: 'Interstate answered with a problem (' + r.status + '). Nothing was changed' };
      areas = r.status === 200;                               // 403 = the key has no permission for areas; calls may still work
    }
    await cfg().set({ mode: want, by: who.unit, at: now(), ...(areas === null ? {} : { areas }) }, { merge: true });
    await log(who.unit, 'switch', 'Interstate connection turned ' + want); return { ok: true, mode: want, areas };
  }

  async function http(req, res) {
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
    const b = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {};
    const f = Object.prototype.hasOwnProperty.call(ACTIONS, b.action) ? ACTIONS[b.action] : null; if (!f) { res.status(400).json({ ok: false, error: 'unknown action' }); return; }
    try { const who = await staff(b); if (who.code) { res.status(who.code).json({ ok: false, error: who.error }); return; }
      const { code, ...r } = await f(who, b); res.status(code || 200).json({ ok: !code || code === 200, ...r }); }
    catch (e) { console.error('interstate', b.action, e); res.status(500).json({ ok: false, error: 'Something went wrong on our server' }); }
  }
  const ACTIONS = { send, covered, dismiss, lookup, area, mode };

  // ── Alerts ──
  async function tell(pick, title, body, tag) {
    const snap = await db().collection('pushTokens').get(), ids = []; snap.forEach(d => { const x = d.data() || {}; if (pick(opt.norm(x.unit), String(x.role || '').toLowerCase())) ids.push(d.id); });
    let sent = 0; await Promise.all(ids.map(async token => { try {
      await admin.messaging().send({ token, data: { title, body, url: '/cobc-dispatch/?page=dispatch', urgent: 'false', callId: '', tag },
        android: { priority: 'high', notification: { title, body, channelId: 'cobc_alerts', icon: 'ic_stat_cobc', color: '#D4A93A', sound: 'default', visibility: 'public' } }, webpush: { headers: { Urgency: 'high' } } }); sent++;
    } catch (e) { console.warn('interstate: alert failed', e.code || e.message); } })); return sent;
  }
  // Trouble alerts go to whoever is on duty (Primary + Secondary), every admin, and the sender (owner, Dec 17 2026).
  // Nobody on duty, or the schedule can't be read: every dispatcher, so it is never missed.
  async function dutyNow() {
    try { const [a, b] = await db().getAll(db().doc('config/dispatchSchedule'), db().doc('config/schedOverrides')); return onDuty((a.data() || {}).schedule, (b.data() || {}).overrides, now()); }
    catch (e) { console.error('interstate: schedule', e.message); return []; }
  }
  const markSeen = (d, units) => (units.length ? col().doc(d.ref).update({ seen: admin.firestore.FieldValue.arrayUnion(...units) }) : null);
  const title = d => d.callNum ? 'Call #' + d.callNum : 'Interstate call', about = d => [d.call.nature, d.call.address].filter(Boolean).join(' · ').slice(0, 140);
  async function tellFor(ev, d, dutyKnown) {
    const duty = dutyKnown || await dutyNow(), trouble = (u, r) => /admin/.test(r) || u === d.by || (duty.length ? duty.includes(u) : /dispatch/.test(r));
    if (ev === 'rejected' || ev === 'nag') await markSeen(d, duty);      // they know now: no second alert as a "shift change"
    if (ev === 'rejected') return tell(trouble, '🌐 Interstate can’t take ' + title(d), (d.reason ? d.reason + '. ' : '') + about(d), 'cobc-is-' + d.ref + '-rej');
    if (ev === 'nag') return tell(trouble, '🌐 Interstate hasn’t answered ' + title(d), 'Sent 5 minutes ago. Call them: ' + PHONE, 'cobc-is-' + d.ref + '-nag');
    // Good news: the sender; if their shift is over, whoever is on duty now too.
    if (ev === 'covered') return tell(u => u === d.by || (!duty.includes(d.by) && duty.includes(u)), '🌐 Interstate is on ' + title(d), [d.coveredBy, about(d)].filter(Boolean).join(' · '), 'cobc-is-' + d.ref + '-cov');
    return 0;
  }

  // ── Interstate tells us something. No valid signature = refused, nothing is read or saved. ──
  async function callback(req, res) {
    if (req.method !== 'POST') { res.status(405).json({ ok: false }); return; }
    const secret = opt.secret(); if (!secret) { res.status(503).json({ ok: false }); return; }
    const raw = req.rawBody; if (!raw || raw.length > 100000 || !goodSignature(secret, raw, req.get('X-Callback-Signature'))) { console.warn('interstate: callback refused (signature)'); res.status(401).json({ ok: false, error: 'bad signature' }); return; }
    try {
      let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch (e) { res.status(400).json({ ok: false }); return; }
      const ref = String((ev && ev.data && ev.data.external_reference_id) || ''), id = line((ev && ev.meta && ev.meta.event_id) || 'sig:' + String(req.get('X-Callback-Signature')).slice(-64), 200);   // both are covered by the signature
      if (!/^cobc-[a-z0-9-]{8,60}$/.test(ref)) { console.warn('interstate: callback for an unknown call'); res.json({ ok: true, matched: false }); return; }
      const doc = col().doc(ref);
      const r = await db().runTransaction(async t => {
        const s = await t.get(doc); if (!s.exists) return { matched: false };
        const d = s.data(); if (id && (d.events || []).includes(id)) return { matched: true, duplicate: true };
        if (now() - d.at > REPLAY_MS) return { matched: true, ignored: true };   // an old message played again
        const up = applyEvent(d, ev); if (!up) return { matched: true, ignored: true };
        const moved = !!up.state; up.events = [...(d.events || []), id].filter(Boolean).slice(-30); up.lastEventAt = now(); if (up.state === 'rejected') up.watch = true;
        if (moved && up.state !== 'closed') up.open = true;   // news about a call somebody already hid
        t.update(doc, up); return { matched: true, moved, d: { ...d, ...up } };
      });
      console.log('interstate: callback ' + line(ev.event_type, 20) + ' ' + ref + (r.matched ? r.duplicate ? ' (repeat)' : r.ignored ? ' (ignored)' : '' : ' (not ours)'));
      if (r.moved) {
        await log('', ev.event_type, title(r.d) + ' ' + ev.event_type + (r.d.reason && ev.event_type === 'rejected' ? ': ' + r.d.reason : '') + (ev.event_type === 'covered' && r.d.coveredBy ? ' by ' + r.d.coveredBy : ''), r.d.callId);
        try { await tellFor(ev.event_type, r.d); } catch (e) { console.error('interstate alert', e); }
      }
      res.json({ ok: true, matched: r.matched, duplicate: !!r.duplicate });
    } catch (e) { console.error('interstate callback', e); res.status(500).json({ ok: false }); }   // they try again
  }

  // ── Every minute, only for calls that still need somebody (one small read when there are none) ──
  //   1. Nobody at Interstate accepted or rejected within 5 minutes: one alert.
  //   2. The shift changed, or a fill-in took over: the new person gets ONE alert listing what is still waiting.
  async function nag() {
    const q = await col().where('watch', '==', true).limit(50).get(); if (q.empty) return 0;
    const t0 = now(), duty = await dutyNow(), open = []; let n = 0;
    for (const x of q.docs) {
      const d = await db().runTransaction(async t => {
        const s = await t.get(x.ref), r = s.data(); if (!r || !r.watch) return null;
        if (!needsUs(r, t0)) { if (r.state !== 'sending') t.update(x.ref, { watch: false }); return null; }
        const due = r.state === 'received' && !r.nagged && t0 - (r.receivedAt || r.at) >= NAG_MS; if (due) t.update(x.ref, { nagged: t0 });
        return { ...r, due };
      });
      if (!d) continue;
      if (d.due) { await tellFor('nag', d, duty); n++; } else if (duty.some(u => !(d.seen || []).includes(u))) open.push(d);
    }
    for (const u of duty) {
      const mine = []; for (const d of open) if (!(d.seen || []).includes(u) && !(await handled(d))) mine.push(d);
      if (!mine.length) continue;
      for (const d of mine) await markSeen(d, [u]);                      // remember first: a repeat every minute would be worse than one miss
      const ago = d => Math.max(1, Math.floor((t0 - d.at) / 60000)) + ' min', say = d => title(d) + (d.state === 'rejected' ? ': they can’t take it' : d.state === 'received' ? ': no answer yet, ' + ago(d) : ': may not have reached them');
      await tell(k => k === u, '📋 You’re on duty: ' + mine.length + ' Interstate call' + (mine.length > 1 ? 's' : '') + ' waiting', mine.slice(0, 6).map(say).join('\n') + (mine.length > 6 ? '\n+ ' + (mine.length - 6) + ' more' : ''), 'cobc-is-duty-' + u + '-' + t0); n++;
    }
    return n;
  }
  // Interstate doesn't have it, and our own call is finished or one of ours is on it: nothing left to do.
  async function handled(d) {
    if (d.state === 'received' || !d.callId) return false;
    const c = (await db().collection('calls').doc(d.callId).get()).data(); if (!c) return false;
    return ['done', 'cancelled'].includes(c.status) || (c.responders || []).some(r => r && r.unit);
  }
  return { http, callback, nag };
};
Object.assign(module.exports, { callBody, readCall, applyEvent, onDuty, goodSignature, ORG_NAME });
