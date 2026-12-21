/**
 * COBC Dispatch — login Cloud Function
 * Firebase project: cobc-dispatch
 *
 * getAuthToken — returns a Firebase custom token with {authorized:true} (what the
 * Firestore rules and the push server check) ONLY after real proof of membership:
 *
 *   { unit: "BC-38", pin: "1234" }   → PIN must belong to THAT unit (checked by the
 *                                       equipment backend's getMemberByPin).
 *                                       5 wrong tries per unit → 15-min lockout;
 *                                       too many wrong tries overall → all PIN logins
 *                                       pause for the rest of the hour (stops scripts).
 *   { googleIdToken: "<jwt>" }       → Google One Tap credential, verified with Google.
 *   { googleAccessToken: "<token>" } → Google button flow, verified with Google.
 *   { action: "refreshRole" }       → signed-in phone: new login if the sheet role changed.
 *   { action: "pk…" }                → Face ID / fingerprint (passkeys), see handlePasskey.
 *
 * Retired (2026-11-15): { email } alone and { pin } without unit — those let anyone
 * who knew a member's email, or guessed any PIN, log in as a member.
 *
 * Deploy:  firebase deploy --only functions:getAuthToken
 */

const { onRequest } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const admin = require('firebase-admin');
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

admin.initializeApp();

// Equipment backend web app — source of truth for member data.
const APPS_SCRIPT_URL =
  'https://script.google.com/macros/s/AKfycbwjnEHbt8v1aVKUO7361uc8XTodz5yBWGKoRgQ3H26UFOJeAQarVQAGaEuYj277Ed14rw/exec';

// The dispatch app's Google sign-in client (index.html GOOGLE_CLIENT_ID).
const GOOGLE_CLIENT_ID = '292943991082-m13o9bee38d96s6f1vl3pk5oco8jojcr.apps.googleusercontent.com';
// The equipment app's Google sign-in client (chaverim-equipment index.html), Nov 2026.
const GOOGLE_CLIENT_IDS = [GOOGLE_CLIENT_ID, '1083295682041-ssk7ah1msjlgrj5o2l6t2astj556mblj.apps.googleusercontent.com'];

const UNIT_MAX_FAILS   = 5;                 // per unit
const UNIT_WINDOW_MS   = 15 * 60 * 1000;    // 15 minutes
const GLOBAL_MAX_FAILS = 40;                // all units together
const GLOBAL_WINDOW_MS = 60 * 60 * 1000;    // 1 hour

// ── Face ID / fingerprint (passkeys) ──────────────────────────────────────────
// The phone's biometric unlocks a private key that never leaves the device; the
// server stores only the matching PUBLIC key (Firestore 'passkeys') and checks a
// signed, single-use challenge before issuing the member login.
const RP_ID     = 'aryehw330-lgtm.github.io';
const RP_ORIGIN = 'https://aryehw330-lgtm.github.io';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

async function memberFromIdToken(req) {
  const h = String(req.get('Authorization') || '');
  const tok = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!tok) return null;
  try {
    const d = await admin.auth().verifyIdToken(tok);
    if (d.authorized !== true || !d.unit) return null;
    return { unit: normUnit(d.unit), role: d.role || 'member' };
  } catch (e) { return null; }
}
// The equipment server only gives the member list to signed-in phones or to this server.
// This server proves who it is with a Google-signed identity token for its own service
// account (no shared secret). Cached until shortly before it expires.
let _svcTok = null, _svcTokExp = 0;
async function _svcIdentity() {
  if (_svcTok && Date.now() < _svcTokExp) return _svcTok;
  try {
    const r = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=cobc-equipment-read&format=full',
      { headers: { 'Metadata-Flavor': 'Google' } });
    if (!r.ok) return '';
    _svcTok = (await r.text()).trim(); _svcTokExp = Date.now() + 45 * 60 * 1000;
    return _svcTok;
  } catch (e) { return ''; }
}
async function _membersUrl() {
  const t = await _svcIdentity();
  return APPS_SCRIPT_URL + '?action=getMembers' + (t ? '&svc=' + encodeURIComponent(t) : '');
}
// Dec 17 2026: who may sign in, roles and PINs come from our own locked records (memberAuth.js), not the sheet.
const PIN_PEPPER = require('firebase-functions/params').defineSecret('PIN_PEPPER');
async function svcPost(body) {
  const r = await fetch(APPS_SCRIPT_URL, { method: 'POST', redirect: 'follow', body: JSON.stringify(Object.assign({ svc: await _svcIdentity() }, body)) });
  return r.json();
}
const members = require('./memberAuth')(admin, normUnit, {
  pepper: () => PIN_PEPPER.value(),
  readSheet: async () => { const j = await svcPost({ action: 'svcMemberList' }); if (!j || !j.ok) throw new Error('member list: ' + ((j && j.error) || 'no answer')); return j.rows; },
  markSheet: (marks) => svcPost({ action: 'svcPinMarks', marks }),
  sendRoles: (roles) => svcPost({ action: 'svcRoles', roles }),
  sendCuts: (cuts) => svcPost({ action: 'svcPinCuts', cuts }),
  notify: (t, b) => nameCheck.notifyAdmins(t, b),
});
const myStats = require('./myStats')(admin, normUnit);
async function memberByUnit(unit) {
  if (await members.on()) return members.byUnit(unit);
  const r = await fetch(await _membersUrl(), { redirect: 'follow' });
  const j = await r.json();
  const m = (j.members || []).find(x => normUnit(x.id || x.unit) === unit);
  return m || null;
}
const b64u = (buf) => Buffer.from(buf).toString('base64url');
// A member who was removed and later re-added gets their login turned back on.
async function ensureLoginEnabled(uid) {
  try { const u = await admin.auth().getUser(uid); if (u.disabled) await admin.auth().updateUser(uid, { disabled: false }); }
  catch (e) { /* user-not-found: first sign-in, nothing to do */ }
}

// ── Role changes (Dec 2026) ───────────────────────────────────────────────────
// A login carries the member's role from the moment it was made. These keep it in step with
// column E of the member sheet. serverState is blocked to every app user.
const normRole = (r) => String(r || '').toLowerCase().split(',').map(x => x.trim()).filter(Boolean).sort().join(', ');
const STAFF_ROLES = ['admin', 'dispatch', 'search supervisor', 'equipment'];
// True when the old role allowed something the new one doesn't.
const lostAccess = (was, now) => STAFF_ROLES.some(k => normRole(was).includes(k) && !normRole(now).includes(k));
const mintedRef = () => admin.firestore().collection('serverState').doc('mintedRoles');
// Remember which role we last gave this member (so the hourly check knows who is out of date).
async function noteMinted(unit, role) {
  try { await mintedRef().set({ roles: { [normUnit(unit)]: normRole(role) } }, { merge: true }); }
  catch (e) { console.error('noteMinted failed', e); }
}
// A signed-in phone asks "did my role change?". The answer comes only from the member sheet.
async function handleRefreshRole(req, res) {
  const h = String(req.get('Authorization') || '');
  let d = null;
  try { d = await admin.auth().verifyIdToken(h.startsWith('Bearer ') ? h.slice(7) : '', true); } catch (e) { /* not signed in, or signed out by the server */ }
  if (!d || d.authorized !== true || !d.unit) { res.status(401).json({ ok: false, error: 'Sign in first' }); return; }
  const unit = normUnit(d.unit);
  const m = await memberByUnit(unit);
  const role = String((m && (m.status || m.role)) || '').trim().toLowerCase();
  if (!m || !role) { res.json({ ok: false, error: 'Role not found' }); return; }
  if (normRole(role) === normRole(d.role)) { await noteMinted(unit, role); res.json({ ok: true, same: true, role }); return; }
  const token = await admin.auth().createCustomToken('member-' + unit, { authorized: true, unit: m.id || unit, role });
  await noteMinted(unit, role);
  console.log('refreshRole: BC-' + unit + ' ' + normRole(d.role) + ' -> ' + normRole(role));
  res.json({ ok: true, role, token });
}
// Part of the hourly check: anyone who lost dispatch / admin / search supervisor / equipment and
// whose phone hasn't picked it up is signed out. Skips itself if it would hit more than 5 people
// at once (that means the sheet was misread, not that 5 people were demoted).
async function signOutLostRoles(rosterRoles) {
  const snap = await mintedRef().get();
  const minted = (snap.exists && snap.data().roles) || {};
  const save = {}, out = [];
  for (const u of Object.keys(rosterRoles)) {
    const now = normRole(rosterRoles[u]); if (!now) continue;
    if (!minted[u]) save[u] = now;
    else if (lostAccess(minted[u], now)) out.push(u);
  }
  if (out.length > 5) { console.error('roles: ' + out.length + ' people would be signed out, looks wrong, skipping'); out.length = 0; }
  for (const u of out) {
    try { await admin.auth().revokeRefreshTokens('member-' + u); save[u] = normRole(rosterRoles[u]); }
    catch (e) { if (e.code === 'auth/user-not-found') save[u] = normRole(rosterRoles[u]); else console.error('roles: sign out failed BC-' + u, e); }
  }
  if (Object.keys(save).length) await mintedRef().set({ roles: save }, { merge: true });
  return out.map(u => 'BC-' + u);
}

async function handlePasskey(req, res, body) {
  const db = admin.firestore();
  const act = body.action;

  // Signed-in member: start / finish setting up Face ID on this phone.
  if (act === 'pkRegOptions' || act === 'pkRegVerify' || act === 'pkList' || act === 'pkRemove') {
    const me = await memberFromIdToken(req);
    if (!me) { res.status(401).json({ ok: false, error: 'Sign in first' }); return; }
    const mine = await db.collection('passkeys').where('unit', '==', me.unit).get();

    if (act === 'pkList') {
      res.json({ ok: true, passkeys: mine.docs.map(d => ({ id: d.id, device: d.data().device || '', createdAt: d.data().createdAt || 0 })) });
      return;
    }
    if (act === 'pkRemove') {
      const id = String(body.id || '');
      const doc = mine.docs.find(d => d.id === id);
      if (doc) await doc.ref.delete();
      res.json({ ok: true, removed: !!doc });
      return;
    }
    if (act === 'pkRegOptions') {
      const options = await generateRegistrationOptions({
        rpName: 'COBC Dispatch', rpID: RP_ID,
        userName: 'BC-' + me.unit, userDisplayName: 'BC-' + me.unit,
        userID: new TextEncoder().encode('member-' + me.unit),
        attestationType: 'none',
        excludeCredentials: mine.docs.map(d => ({ id: d.id, transports: d.data().transports || [] })),
        authenticatorSelection: { residentKey: 'required', userVerification: 'required', authenticatorAttachment: 'platform' },
      });
      await db.collection('pkChallenges').doc('reg_' + me.unit).set({ challenge: options.challenge, exp: Date.now() + CHALLENGE_TTL_MS });
      res.json({ ok: true, options });
      return;
    }
    // pkRegVerify
    const chRef = db.collection('pkChallenges').doc('reg_' + me.unit);
    const ch = await chRef.get();
    await chRef.delete().catch(() => {});
    if (!ch.exists || ch.data().exp < Date.now()) { res.status(400).json({ ok: false, error: 'Setup timed out — try again' }); return; }
    let v;
    try {
      v = await verifyRegistrationResponse({
        response: body.response, expectedChallenge: ch.data().challenge,
        expectedOrigin: RP_ORIGIN, expectedRPID: RP_ID, requireUserVerification: true,
      });
    } catch (e) { res.status(400).json({ ok: false, error: 'Face ID setup could not be verified' }); return; }
    if (!v.verified || !v.registrationInfo) { res.status(400).json({ ok: false, error: 'Face ID setup could not be verified' }); return; }
    const c = v.registrationInfo.credential;
    await db.collection('passkeys').doc(c.id).set({
      unit: me.unit, publicKey: b64u(c.publicKey), counter: c.counter || 0,
      transports: c.transports || [], device: String(body.device || '').slice(0, 80), createdAt: Date.now(),
    });
    res.json({ ok: true });
    return;
  }

  // Signed-out: sign in with Face ID.
  if (act === 'pkAuthOptions') {
    const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'required' });
    const ref = db.collection('pkChallenges').doc();
    await ref.set({ challenge: options.challenge, exp: Date.now() + CHALLENGE_TTL_MS });
    res.json({ ok: true, options, challengeId: ref.id });
    return;
  }
  if (act === 'pkAuthVerify') {
    const chRef = db.collection('pkChallenges').doc(String(body.challengeId || 'x'));
    const ch = await chRef.get();
    await chRef.delete().catch(() => {});
    if (!ch.exists || ch.data().exp < Date.now()) { res.status(400).json({ ok: false, error: 'Sign-in timed out — try again' }); return; }
    const credId = String((body.response && body.response.id) || '');
    const pkRef = db.collection('passkeys').doc(credId || 'x');
    const pk = await pkRef.get();
    if (!credId || !pk.exists) { res.status(401).json({ ok: false, error: 'This Face ID is not set up for COBC on this phone. Sign in with your PIN, then set it up in Settings.' }); return; }
    let v;
    try {
      v = await verifyAuthenticationResponse({
        response: body.response, expectedChallenge: ch.data().challenge,
        expectedOrigin: RP_ORIGIN, expectedRPID: RP_ID, requireUserVerification: true,
        credential: { id: credId, publicKey: Buffer.from(pk.data().publicKey, 'base64url'), counter: pk.data().counter || 0, transports: pk.data().transports || [] },
      });
    } catch (e) { res.status(401).json({ ok: false, error: 'Face ID could not be verified' }); return; }
    if (!v.verified) { res.status(401).json({ ok: false, error: 'Face ID could not be verified' }); return; }
    await pkRef.update({ counter: v.authenticationInfo.newCounter || 0, lastUsed: Date.now() });

    const unit = pk.data().unit;
    const m = await memberByUnit(unit);
    if (!m) { res.status(401).json({ ok: false, error: 'Not on the member list anymore' }); return; }
    await ensureLoginEnabled('member-' + unit);
    const token = await admin.auth().createCustomToken('member-' + unit, {
      authorized: true, unit: m.id || unit, role: String(m.status || m.role || 'member').toLowerCase(),
    });
    await noteMinted(unit, m.status || m.role || 'member');
    res.json({ ok: true, token, member: m });
    return;
  }
  res.status(400).json({ ok: false, error: 'unknown action' });
}

function normUnit(u) { return String(u || '').trim().toUpperCase().replace(/^BC-?/, '').replace(/^0+(?=\d)/, ''); }

// ── PIN-attempt throttle (Firestore, server-only collection) ──────────────────
async function throttleState(key, windowMs) {
  const ref = admin.firestore().collection('authThrottle').doc(key);
  const snap = await ref.get();
  const d = snap.exists ? snap.data() : {};
  const now = Date.now();
  if (!d.start || now - d.start > windowMs) return { ref, fails: 0, start: now, windowMs };
  return { ref, fails: d.fails || 0, start: d.start, windowMs };
}
async function addFail(st) { await countFail([st]); }
// The app checks a PIN twice at the same moment (here and through the equipment server). The same wrong
// PIN for the same unit within a minute counts once, so people really get 5 tries.
async function countFail(sts, what) {
  const tag = what ? require('crypto').createHmac('sha256', PIN_PEPPER.value()).update('try|' + what).digest('hex').slice(0, 24) : '';
  await admin.firestore().runTransaction(async t => {
    const ss = []; for (const st of sts) ss.push(await t.get(st.ref));
    const now = Date.now(), d0 = ss[0].exists ? ss[0].data() : {};
    if (tag && d0.tag === tag && now - (d0.last || 0) < 60000) return;
    sts.forEach((st, i) => { const d = ss[i].exists ? ss[i].data() : {}, old = !d.start || now - d.start > st.windowMs; t.set(st.ref, Object.assign({ fails: (old ? 0 : d.fails || 0) + 1, start: old ? now : d.start, last: now }, i === 0 && tag ? { tag } : {}), { merge: true }); });
  });
}

// ── Google verification (no extra libraries: Google's tokeninfo endpoint) ────
async function emailFromGoogle(idToken, accessToken) {
  const q = idToken ? ('id_token=' + encodeURIComponent(idToken))
                    : ('access_token=' + encodeURIComponent(accessToken));
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?' + q);
  if (!r.ok) return null;
  const t = await r.json();
  const aud = t.aud || t.azp || t.issued_to;
  if (!GOOGLE_CLIENT_IDS.includes(aud) && !GOOGLE_CLIENT_IDS.includes(t.azp)) return null;   // token made for OUR apps
  if (Number(t.exp || 0) * 1000 < Date.now()) return null;                  // not expired
  if (!(t.email_verified === true || t.email_verified === 'true' ||
        t.verified_email === true || t.verified_email === 'true')) return null;
  return String(t.email || '').trim().toLowerCase() || null;
}

exports.getAuthToken = onRequest(
  { region: 'us-east1', timeoutSeconds: 60, memory: '512MiB', cors: true, secrets: [PIN_PEPPER] },
  async (req, res) => {
    if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
    if (req.method !== 'POST')    { res.status(405).json({ ok: false, error: 'POST only' }); return; }

    const body = req.body || {};
    if (typeof body.action === 'string' && body.action.startsWith('pk')) {
      try { await handlePasskey(req, res, body); }
      catch (e) { console.error('passkey error:', e); res.status(500).json({ ok: false, error: 'Face ID service error' }); }
      return;
    }
    if (body.action === 'refreshRole') {
      try { await handleRefreshRole(req, res); }
      catch (e) { console.error('refreshRole error:', e); res.status(500).json({ ok: false, error: 'Could not check the role' }); }
      return;
    }
    if (['roleAnswer', 'adminPin', 'adminSaved'].includes(body.action)) {
      try { if (!(await members.on())) { res.json({ ok: false, off: true, error: 'Not switched on yet' }); return; } await members.adminAction(body, res); }
      catch (e) { console.error(body.action + ' error:', e); res.status(500).json({ ok: false, error: 'Could not save. Nothing was changed' }); }
      return;
    }
    if (body.action === 'myStats') {
      try {
        const who = await admin.auth().verifyIdToken(String(body.authToken || '')).catch(() => null);
        if (!who || who.authorized !== true || !who.unit) { res.status(401).json({ ok: false, error: 'Sign in again' }); return; }
        res.json(await myStats.get(who.unit, String(who.role || '').toLowerCase(), body.name)); return;
      } catch (e) { console.error('myStats error:', e); res.status(500).json({ ok: false, error: 'Stats are not available right now' }); return; }
    }
    const pin = body.pin ? String(body.pin).trim() : '';
    const unit = normUnit(body.unit);
    let memberData = null;

    try {
      if (pin) {
        // ── PIN + unit ─────────────────────────────────────────────────────
        if (!unit) { res.status(400).json({ ok: false, error: 'unit required with PIN' }); return; }
        const g = await throttleState('global', GLOBAL_WINDOW_MS);
        if (g.fails >= GLOBAL_MAX_FAILS) {
          res.status(429).json({ ok: false, error: 'Too many failed sign-ins. Try again later.' }); return;
        }
        const u = await throttleState('unit_' + unit, UNIT_WINDOW_MS);
        if (u.fails >= UNIT_MAX_FAILS) {
          res.status(429).json({ ok: false, error: 'Too many wrong PINs for this unit. Wait 15 minutes.' }); return;
        }
        // Nov 2026: send our signed identity so the equipment server doesn't count this repeat
        // check as a second wrong PIN (we count our own above) — 5 tries everywhere.
        if (await members.on()) {
          memberData = await members.byPin(unit, pin);
          // Maybe the office just added them: read the sheet once and try again.
          if (!memberData && await members.syncSoon()) memberData = await members.byPin(unit, pin);
          if (!memberData) await countFail([u, g], unit + '|' + pin);
        } else {
        const _pst = await _svcIdentity();
        const r = await fetch(APPS_SCRIPT_URL + '?action=getMemberByPin&pin=' + encodeURIComponent(pin) +
                              '&unit=' + encodeURIComponent('BC-' + unit) + (_pst ? '&svc=' + encodeURIComponent(_pst) : ''), { redirect: 'follow' });
        const j = await r.json();
        if (j && j.id && normUnit(j.id) === unit) {
          memberData = j;
        } else {
          await addFail(u); await addFail(g);
        }
        }

      } else if (body.googleIdToken || body.googleAccessToken) {
        // ── Google sign-in (verified with Google) ─────────────────────────
        const email = await emailFromGoogle(body.googleIdToken, body.googleAccessToken);
        if (!email) { res.status(401).json({ ok: false, error: 'Google sign-in could not be verified' }); return; }
        // Nov 2026: the equipment server only answers this for us (signed service identity).
        if (await members.on()) {
          memberData = await members.byEmail(email);
          if (!memberData && await members.syncSoon()) memberData = await members.byEmail(email);
        } else {
        const _st = await _svcIdentity();
        const r = await fetch(APPS_SCRIPT_URL + '?action=checkMemberEmail&email=' + encodeURIComponent(email)
                              + (_st ? '&svc=' + encodeURIComponent(_st) : ''), { redirect: 'follow' });
        const j = await r.json();
        if (j && j.authorized && j.id) memberData = Object.assign({ email: email }, j);
        }

      } else {
        res.status(400).json({ ok: false, error: 'unit + PIN, or Google sign-in, required' }); return;
      }
    } catch (err) {
      console.error('verification failed:', err);
      res.status(500).json({ ok: false, error: 'Verification service unavailable' });
      return;
    }

    if (!memberData) { res.status(401).json({ ok: false, error: 'Not authorized' }); return; }

    // Choose a new PIN: the right current PIN was just proven above.
    if (body.action === 'pinChange') {
      if (!(await members.on())) { res.json({ ok: false, off: true, error: 'Not switched on yet' }); return; }
      if (!pin) { res.json({ ok: false, error: 'Current PIN required' }); return; }
      const np = String(body.newPin || '').trim(), bad = np === pin ? 'New PIN must be different from your current PIN' : members.pinProblem(np);
      if (bad) { res.json({ ok: false, error: bad }); return; }
      const done = await members.setPin(normUnit(memberData.id), np, {});
      res.json(done ? { ok: true } : { ok: false, error: 'Could not save the new PIN' }); return;
    }
    // The equipment server only asks "is this PIN right?": no sign-in is made for it.
    if (body.checkOnly === true && await members.on()) { res.json({ ok: true, member: memberData }); return; }

    // Don't send secrets back to the browser (session pass / PIN fields from the backend).
    const safeMember = {
      id: memberData.id, unit: memberData.unit || memberData.id, name: memberData.name,
      first: memberData.first || memberData.firstName, last: memberData.last || memberData.lastName, status: memberData.status,
      firstName: memberData.firstName || memberData.first, lastName: memberData.lastName || memberData.last,
      phone: memberData.phone || '', carAccess: memberData.carAccess === true,
      email: memberData.email, sess: memberData.sess, tempPin: memberData.tempPin === true
    };

    const uid = 'member-' + normUnit(memberData.id);
    const claims = {
      authorized: true,
      unit: memberData.id || memberData.unit || '',
      role: String(memberData.status || 'member').toLowerCase()
    };
    let customToken;
    try {
      await ensureLoginEnabled(uid);
      customToken = await admin.auth().createCustomToken(uid, claims);
      await noteMinted(memberData.id, claims.role);
    } catch (err) {
      console.error('createCustomToken failed:', err);
      res.status(500).json({ ok: false, error: 'Token generation failed' });
      return;
    }
    res.json({ ok: true, token: customToken, member: safeMember });
  }
);


// ── Member sheet changes → ask an admin (Dec 17 2026), see nameCheck.js ──────────
const nameCheck = require('./nameCheck')(admin, normUnit, { newPerson: (u, at) => members.resetPerson(u, at) });
exports.answerNameCheck = onRequest({ region: 'us-east1', cors: true, maxInstances: 3, timeoutSeconds: 60, memory: '512MiB', secrets: [PIN_PEPPER] }, nameCheck.http);

// ── Cut off removed members (runs every hour) ─────────────────────────────────
// Anyone whose BC# is no longer on the member sheet has their app login turned off
// on every phone (their current sign-in stops working within an hour). If they are
// added back, their next sign-in turns it on again.
// Safety: if the member list can't be read or looks wrong (fewer than 50 people),
// it does nothing — a glitch must never sign everyone out.
// The office's sheet → our sign-in records, every 10 minutes (and right away when someone new can't get in).
exports.syncMembers = onSchedule({ schedule: 'every 10 minutes', region: 'us-east1', timeZone: 'America/New_York', secrets: [PIN_PEPPER], memory: '512MiB', timeoutSeconds: 300, maxInstances: 1 }, async () => {
  const ref = admin.firestore().collection('serverState').doc('authSetup'), d = await ref.get(), step = d.exists && d.data().step;
  if (step) { await ref.set({ step: '', last: step, startedAt: Date.now() }); let r; try { r = await authSetup(step); } catch (e) { console.error('authSetup', e); r = { ok: false, error: String(e.message || e) }; } await ref.set({ result: JSON.stringify(r), doneAt: Date.now() }, { merge: true }); return; }
  if (!(await members.on())) return;
  try { await members.sync(); } catch (e) { console.error('syncMembers', e); }
});

exports.cutOffRemovedMembers = onSchedule({ schedule: 'every 60 minutes', region: 'us-east1', timeZone: 'America/New_York', secrets: [PIN_PEPPER], memory: '512MiB', timeoutSeconds: 300 }, async () => {
  let roster; const names = {}, rosterRoles = {}, fullNames = {};
  try {
    const r = await fetch(await _membersUrl(), { redirect: 'follow' });
    const j = await r.json();
    roster = new Set((j.members || []).map(m => normUnit(m.id || m.unit)).filter(Boolean));
    (j.members || []).forEach(m => { const u = normUnit(m.id || m.unit); if (u) rosterRoles[u] = m.status || m.role || ''; if (u) fullNames[u] = String(((m.firstName || m.first || '') + ' ' + (m.lastName || m.last || '')).trim() || m.name || ''); if (u) names[u] = String(m.name || ((m.firstName || '') + ' ' + (m.lastName || ''))).toLowerCase().replace(/[^a-z]/g, ''); });
  } catch (e) { console.error('cutOff: roster fetch failed, skipping', e); return; }
  if (roster.size < 50) { console.error('cutOff: roster looks wrong (' + roster.size + '), skipping'); return; }
  // Roles that count are the approved ones, not what the sheet says.
  if (await members.on()) for (const u of Object.keys(rosterRoles)) { const m = await members.byUnit(u); rosterRoles[u] = m ? m.role : ''; }

  // A name changed, a number was given out again, or a member was removed → ask an admin (Dec 17 2026).
  try { await nameCheck.run(fullNames); } catch (e) { console.error('cutOff: name check failed', e); }

  let next, cut = [];
  do {
    const page = await admin.auth().listUsers(1000, next);
    for (const u of page.users) {
      if (!u.uid.startsWith('member-') || u.disabled) continue;
      const unit = normUnit(u.uid.slice(7));
      if (unit && !roster.has(unit)) {
        await admin.auth().updateUser(u.uid, { disabled: true });
        await admin.auth().revokeRefreshTokens(u.uid);
        cut.push('BC-' + unit);
      }
    }
    next = page.pageToken;
  } while (next);
  // Reassigned BC numbers (Nov 2026): if the name on a BC# changed since the last run, the
  // number went to a different person — sign out every phone still signed in as that BC#
  // (the old member's session ends within the hour; the new member signs in with their PIN).
  // The name list is kept server-side only (serverState is blocked to all app users).
  const reassigned = [];
  try {
    const ref = admin.firestore().collection('serverState').doc('rosterNames');
    const prevDoc = await ref.get();
    const prev = prevDoc.exists ? (prevDoc.data().names || {}) : null;
    if (prev) {
      for (const u of Object.keys(names)) {
        if (prev[u] && names[u] && prev[u] !== names[u]) {
          try { await admin.auth().revokeRefreshTokens('member-' + u); reassigned.push('BC-' + u); }
          catch (e) { if (e.code !== 'auth/user-not-found') console.error('cutOff: revoke failed BC-' + u, e); }
        }
      }
    }
    await ref.set({ names, at: Date.now() });
  } catch (e) { console.error('cutOff: reassigned check failed', e); }
  let lost = [];
  try { lost = await signOutLostRoles(rosterRoles); } catch (e) { console.error('cutOff: role check failed', e); }
  console.log('cutOff: lost access (signed out)=' + (lost.join(', ') || 'none'));
  console.log('cutOff: roster=' + roster.size + ' cut off=' + (cut.join(', ') || 'none') + ' reassigned (signed out)=' + (reassigned.join(', ') || 'none'));
});


// ── Full monthly backup (runs nightly; writes once per month) ─────────────────
// Copies EVERY call plus the logs, stats and settings into fullBackups/<YYYY-MM>,
// gzipped and split into parts under the 1 MB document limit. The database rules
// block fullBackups from every app user (no rule matches it), so only this server
// code can read or write it. If a month's copy is missing or failed, the next
// night tries again. Keeps the last 24 months.
const zlib = require('zlib');
const FULL_BACKUP_COLLECTIONS = [
  'calls', 'auditLog', 'statsHistory', 'callerProfiles', 'commandHistory', 'commandLog',
  'commandLocations', 'config', 'members', 'callTypes', 'telzioCalls',
  'equipmentHistory', 'cobc4History', 'checklistHistory', 'reportHistory'
];
const FULL_BACKUP_KEEP_MONTHS = 24;
const PART_CHARS = 900000;

function _nyMonthKey(d) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit' }).formatToParts(d);
  return p.find(x => x.type === 'year').value + '-' + p.find(x => x.type === 'month').value;
}

async function runFullBackup() {
  const db = admin.firestore();
  const key = _nyMonthKey(new Date());
  const head = db.collection('fullBackups').doc(key);
  const cur = await head.get();
  if (cur.exists && cur.data().complete) { console.log('fullBackup: ' + key + ' already done'); return; }

  const collections = {}, counts = {};
  for (const c of FULL_BACKUP_COLLECTIONS) {
    const snap = await db.collection(c).get();
    collections[c] = snap.docs.map(d => ({ id: d.id, data: d.data() }));
    counts[c] = snap.size;
  }
  const json = JSON.stringify({ at: Date.now(), month: key, collections });
  const b64 = zlib.gzipSync(Buffer.from(json, 'utf8')).toString('base64');
  const parts = Math.ceil(b64.length / PART_CHARS);

  // Clear any half-written attempt, then write the parts, then mark complete.
  const old = await head.collection('parts').get();
  for (const d of old.docs) await d.ref.delete();
  for (let i = 0; i < parts; i++) {
    await head.collection('parts').doc(String(i).padStart(4, '0')).set({ i, data: b64.slice(i * PART_CHARS, (i + 1) * PART_CHARS) });
  }
  await head.set({ month: key, at: Date.now(), parts, counts, rawBytes: json.length, gzBase64Chars: b64.length, complete: true });
  console.log('fullBackup: ' + key + ' written — ' + parts + ' part(s), counts ' + JSON.stringify(counts));

  // Keep the newest 24 months.
  const all = await db.collection('fullBackups').orderBy('month', 'desc').get();
  const extra = all.docs.slice(FULL_BACKUP_KEEP_MONTHS);
  for (const d of extra) {
    const ps = await d.ref.collection('parts').get();
    for (const p of ps.docs) await p.ref.delete();
    await d.ref.delete();
    console.log('fullBackup: removed old ' + d.id);
  }
}

exports.monthlyFullBackup = onSchedule(
  { schedule: 'every day 03:15', region: 'us-east1', timeZone: 'America/New_York', timeoutSeconds: 540, memory: '1GiB' },
  async () => { await runFullBackup(); }
);

// ── Daily app backup, 11:50 PM, saved under the NEXT day's date (Dec 2026) ───────────────────────────────────────
// Writes backups/{date} (+ pieces) in the same format as the app's _writeCloudBackup, so the
// app's Restore list can use it and no phone has to read a year of calls. (At 12:05 AM a phone
// opened just after midnight got there first, Dec 16.) If this ever fails,
// the first dispatch/admin phone of the day writes the copy itself.
// Equipment, members and locations come from the Google Sheet, which only the phones load: they are
// carried over from the last copy, and the first dispatch/admin phone of the day refreshes them.
const DAILY_CONFIG_DOCS = ['dispatchSchedule', 'schedOverrides', 'commonCalls', 'customCarData', 'vehicles', 'numbers'];
const DAILY_PART_BYTES = 600 * 1024;
const DAILY_KEEP_DAYS = 30;
async function runDailyBackup() {
  const db = admin.firestore(), col = db.collection('backups'), now = Date.now();
  const key = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now + 15 * 60000));
  const cur = await col.doc(key).get();
  if (cur.exists && Array.isArray(cur.data().callParts)) { console.log('dailyBackup: ' + key + ' already done'); return; }

  const last = await col.orderBy('at', 'desc').limit(1).get();
  const prev = last.empty ? {} : last.docs[0].data();
  const config = {};
  for (const id of DAILY_CONFIG_DOCS) { const d = await db.collection('config').doc(id).get(); if (d.exists) config[id] = d.data(); }
  const snap = await db.collection('calls').where('createdAt', '>=', now - 366 * 86400000).get();

  const parts = []; let piece = [], size = 0;
  for (const d of snap.docs) {
    const c = { ...d.data(), id: d.id }, n = Buffer.byteLength(JSON.stringify(c)) + 2;
    if (piece.length && size + n > DAILY_PART_BYTES) { parts.push(piece); piece = []; size = 0; }
    piece.push(c); size += n;
  }
  if (piece.length) parts.push(piece);

  // Pieces first, main record last, so a main record always points at a finished copy.
  const run = Math.random().toString(36).slice(2, 8), ids = [];
  for (let i = 0; i < parts.length; i++) {
    const id = key + '_p' + run + '_' + (i + 1);
    await col.doc(id).set({ partAt: now, partOf: key, calls: parts[i] });
    ids.push(id);
  }
  await col.doc(key).set({
    version: 'server', at: now, by: 'server', calls: [], callParts: ids, callTotal: snap.size, config,
    equipment: prev.equipment || [], numbers: prev.numbers || [], members: prev.members || [], locations: prev.locations || [],
    listsAt: prev.listsAt || prev.at || 0
  });
  console.log('dailyBackup: ' + key + ' written, ' + snap.size + ' calls in ' + parts.length + ' piece(s)');

  for (const f of ['at', 'partAt']) {
    const old = await col.where(f, '<', now - DAILY_KEEP_DAYS * 86400000).get();
    for (const d of old.docs) await d.ref.delete();
  }
}
exports.dailyBackup = onSchedule(
  { schedule: 'every day 23:50', region: 'us-east1', timeZone: 'America/New_York', timeoutSeconds: 300, memory: '512MiB', retryCount: 2 },
  async () => { await runDailyBackup(); }
);

// ── Caller waiver (Jotform) → mark the call as signed (Nov 2026) ─────────────────
// Jotform form → Settings → Integrations → Webhooks → paste this function's URL with ?k=<key>
// (key = secret WAIVER_HOOK_KEY; the full URL is saved in the private Keys folder).
// Matches the submission to a call by the form's hidden "callId" field, or else by the
// caller's phone on an open call. Stores ONLY { signedAt, name, matchedBy, submissionId }.
const { defineSecret } = require('firebase-functions/params');
const WAIVER_HOOK_KEY = defineSecret('WAIVER_HOOK_KEY');
const WAIVER_FORM_IDS = ['212776438913868'];   // + config/waiver.formIds (admin can add the new form)

function _parseMultipart(raw, ctype) {
  const out = {};
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype || '');
  if (!m || !raw) return out;
  const parts = raw.toString('utf8').split('--' + (m[1] || m[2]));
  for (const p of parts) {
    const i = p.indexOf('\r\n\r\n'); if (i < 0) continue;
    const name = /name="([^"]+)"/i.exec(p.slice(0, i)); if (!name) continue;
    out[name[1]] = p.slice(i + 4).replace(/\r\n$/, '');
  }
  return out;
}
function _flatStrings(v, acc) {
  if (v == null) return acc;
  if (typeof v === 'object') { Object.values(v).forEach(x => _flatStrings(x, acc)); return acc; }
  acc.push(String(v)); return acc;
}
function _pickField(answers, re) {
  for (const k of Object.keys(answers || {})) if (re.test(k)) return answers[k];
  return null;
}

exports.jotformWaiver = onRequest({ region: 'us-east1', secrets: [WAIVER_HOOK_KEY], maxInstances: 3 }, async (req, res) => {
  try {
    const db = admin.firestore();
    if (req.method !== 'POST') { res.status(405).send('POST only'); return; }
    const key = String((req.query && req.query.k) || '');
    if (!key || key !== WAIVER_HOOK_KEY.value()) { res.status(403).send('forbidden'); return; }

    const ctype = req.get('content-type') || '';
    let body;
    if (/multipart\/form-data/i.test(ctype)) body = _parseMultipart(req.rawBody || (Buffer.isBuffer(req.body) ? req.body : null), ctype);
    else if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) body = req.body;
    else body = {};
    const formID = String(body.formID || body.formId || '');
    let allowed = WAIVER_FORM_IDS.slice();
    try { const cfg = await db.collection('config').doc('waiver').get(); if (cfg.exists && Array.isArray(cfg.data().formIds)) allowed = allowed.concat(cfg.data().formIds.map(String)); } catch (e) {}
    if (!allowed.includes(formID)) { res.status(200).json({ ok: false, why: 'form not allowed' }); return; }

    let answers = {};
    try { answers = typeof body.rawRequest === 'string' ? JSON.parse(body.rawRequest) : (body.rawRequest || {}); } catch (e) {}
    const callIdRaw = _pickField(answers, /callid$/i) || body.callId || '';
    const callId = String(_flatStrings(callIdRaw, []).join('')).trim();
    const nameV = _pickField(answers, /name/i);
    const name = _flatStrings(nameV, []).join(' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    const phoneDigits = _flatStrings(_pickField(answers, /phone/i), []).join('').replace(/\D+/g, '').slice(-10);
    const now = Date.now();
    const rec = (how) => ({ signedAt: now, name: name || null, matchedBy: how, submissionId: String(body.submissionID || body.submissionId || '') });

    let ref = null, how = '';
    if (callId && /^[A-Za-z0-9_-]{3,80}$/.test(callId)) {
      const d = await db.collection('calls').doc(callId).get();
      if (d.exists) { ref = d.ref; how = 'callId'; }
    }
    if (!ref && phoneDigits.length === 10) {
      const snap = await db.collection('calls').where('status', 'in', ['open', 'active', 'draft']).get();
      let best = null;
      snap.forEach(doc => {
        const c = doc.data() || {};
        const p = String(c.phone || '').replace(/\D+/g, '').slice(-10);
        if (p === phoneDigits && (now - (c.createdAt || 0)) < 24 * 3600 * 1000 && (!best || (c.createdAt || 0) > (best.c.createdAt || 0))) best = { doc, c };
      });
      if (best) { ref = best.doc.ref; how = 'phone'; }
    }
    if (!ref) { console.log('waiver: no matching call', { formID, hasCallId: !!callId, hasPhone: phoneDigits.length === 10 }); res.status(200).json({ ok: false, why: 'no matching call' }); return; }
    await ref.update({ waiver: rec(how), updatedAt: now });
    console.log('waiver: signed', { call: ref.id, how });
    res.status(200).json({ ok: true, call: ref.id, matchedBy: how });
  } catch (e) {
    console.error('waiver error', e);
    res.status(200).json({ ok: false });
  }
});

// ── Phone alerts fan-out (owner, Dec 1 2026) ────────────────────────────────────────────────
// The push server (Apps Script) still decides WHO gets each alert (members' choices, personal
// wording, on-duty dispatchers…) and sends the finished list here in ONE request. This sends to
// every phone at once with Firebase Cloud Messaging and returns a result per phone (so the push
// server can still remove dead phones). Why: Apps Script counts every phone as one request
// against its free 20,000-a-day limit; this way an alert costs ONE request however many phones.
// If this ever fails, the push server falls back to sending phone-by-phone itself.
//   POST { k: <PUSH_FANOUT_KEY>, messages: [ { token, data, android, webpush }, … ] }
//   →    { ok: true, results: [ { ok: true } | { ok: false, code, error } ] }  (same order)
const PUSH_FANOUT_KEY = defineSecret('PUSH_FANOUT_KEY');
// ── Short waiver link (Dec 2026): cobc-dispatch.web.app/w/<code> → the pre-filled WebWaiver form.
// <code> = call.waiverCode, 7 random characters made by the app. Only works for calls from the last
// 7 days; anything else opens the plain form. One database read per tap; nothing is stored.
const WEBWAIVER_URL = 'https://www.webwaiver.com/sign/chaverim-of-bergen-county/liability-release-and-waiver';
function waiverLinkFor(c, now) {
  const q = ['date=' + new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/New_York' })];
  const nm = String(c.caller || '').trim(); if (nm && !/^\d/.test(nm)) q.push('name=' + encodeURIComponent(nm));
  const ph = String(c.phone || '').replace(/\D+/g, '').replace(/^1(?=\d{10}$)/, '');
  if (ph.length >= 10) q.push('phone=' + encodeURIComponent(ph.replace(/^(\d{3})(\d{3})(\d{4})$/, '($1) $2-$3')));
  if (c.callNum) q.push('call=' + encodeURIComponent(c.callNum));
  return WEBWAIVER_URL + '?' + q.join('&');
}
exports.waiverLink = onRequest({ region: 'us-east1', maxInstances: 3, memory: '256MiB' }, async (req, res) => {
  res.set('Cache-Control', 'private, no-store'); res.set('X-Robots-Tag', 'noindex'); res.set('Referrer-Policy', 'no-referrer');
  let to = WEBWAIVER_URL;
  try {
    const code = (/\/([a-z0-9]{7})\/?$/.exec(String(req.path || '')) || [])[1];
    if (code) {
      const s = await admin.firestore().collection('calls').where('waiverCode', '==', code).limit(1).get();
      if (!s.empty) {
        const c = s.docs[0].data(); const at = Number(String(s.docs[0].id).replace(/\D+/g, '')) || 0;
        if (Date.now() - at < 7 * 86400000) to = waiverLinkFor(c, Date.now());
      }
    }
  } catch (e) { console.error('waiverLink', e && e.message); }
  res.redirect(302, to);
});

// ── WebWaiver → "✅ Waiver signed" on the call (Dec 2026) ─────────────────────────────────────
// Every minute: ask WebWaiver who signed today (API Reporting, $1/month on the WebWaiver account)
// and mark the matching call. Setup on WebWaiver: Auto-Fill Links ON, link keys `phone` + `call`,
// API Reporting → Today endpoint ON (2,000/day) with fields Phone Number + Call #.
// Match: Call # → a call from the last 2 days; else the caller's phone → the newest call made
// within 24 h before signing. Firestore is only read when somebody new has signed.
// KNOWN (Dec 16 2026): WebWaiver's "today" runs on UTC days labelled with the New York date, so waivers
// signed 7 PM–midnight (8 PM in summer) only appear in the feed after midnight; they get marked then.
// Stores ONLY { signedAt, name, matchedBy, source, submissionId }. Never touches a call already marked.
const WEBWAIVER_KEY = defineSecret('WEBWAIVER_KEY');            // API key (WebWaiver → API Keys)
const WEBWAIVER_ENDPOINT = defineSecret('WEBWAIVER_ENDPOINT');  // the "Today" endpoint URL
function _nyToMs(s) {   // "2026-12-16T10:42:00" in New York time → ms
  const utc = Date.parse(String(s).replace(/(\.\d+)?Z?$/, '') + 'Z'); if (!utc) return 0;
  const off = t => { const p = {}; new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(new Date(t)).forEach(x => { p[x.type] = +x.value; });
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - t; };
  return utc - off(utc - off(utc));
}
function _waiverRow(r) {
  const f = (r && r.fields) || {}; let phone = '', call = '';
  for (const k of Object.keys(f)) { if (/phone/i.test(k)) phone = String(f[k] || ''); else if (/^call\s*#/i.test(k)) call = String(f[k] || ''); }
  phone = phone.replace(/\D+/g, '').slice(-10);
  return { id: String((r && r.id) || ''), at: _nyToMs(r && r.submitted), name: String((r && r.signedBy) || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    phone: phone.length === 10 ? phone : '', call: (/^\s*#?\s*(\d{1,6})\s*$/.exec(call) || [])[1] || '' };
}
function _waiverMatch(w, calls) {   // calls: [{ id, callNum, phone, createdAt, waiver }]
  if (!w.at) return null;
  const before = calls.filter(c => (Number(c.createdAt) || 0) <= w.at + 60000).sort((a, b) => b.createdAt - a.createdAt);
  if (w.call) { const c = before.find(x => String(x.callNum || '') === w.call && w.at - x.createdAt < 2 * 86400000); if (c) return { call: c, how: 'call #' }; }
  if (w.phone) { const c = before.find(x => String(x.phone || '').replace(/\D+/g, '').slice(-10) === w.phone && w.at - x.createdAt < 86400000); if (c) return { call: c, how: 'phone' }; }
  return null;
}
let _waiverSeen = '';   // what we saw last time (kept while the server stays warm)
async function _checkWaivers(key, endpoint) {
  const r = await fetch(endpoint, { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) { console.error('webwaiver: HTTP ' + r.status); return 0; }
  const j = await r.json(); const rows = (j && j.rows) || [];
  const seen = (j.date || '') + '|' + rows.map(x => x.id).join(',');
  if (!rows.length || seen === _waiverSeen) { _waiverSeen = seen; return 0; }
  const db = admin.firestore();
  const snap = await db.collection('calls').where('createdAt', '>=', Date.now() - 3 * 86400000).get();
  const calls = snap.docs.map(d => Object.assign({}, d.data(), { id: d.id, ref: d.ref }));
  let n = 0, none = 0;
  for (const w of rows.map(_waiverRow).sort((a, b) => a.at - b.at)) {
    const m = _waiverMatch(w, calls);
    if (!m) { none++; continue; }
    if (m.call.waiver && m.call.waiver.signedAt) continue;
    const rec = { signedAt: w.at, name: w.name || null, matchedBy: m.how, source: 'webwaiver', submissionId: w.id };
    await m.call.ref.update({ waiver: rec, updatedAt: Date.now() });
    m.call.waiver = rec; n++; console.log('waiver: signed', { call: m.call.id, how: m.how });
  }
  _waiverSeen = seen;   // only after everything was saved, so a failure is tried again next minute
  if (none) console.log('waiver: no matching call for ' + none + ' of ' + rows.length + ' today');
  console.log('waiver: feed', { date: j.date, tz: j.timeZone, total: j.totalRecords, times: rows.map(x => x.submitted).slice(0, 12) });   // times only, no names
  return n;
}
exports.checkWaivers = onSchedule({ schedule: 'every 1 minutes', region: 'us-east1', timeZone: 'America/New_York', secrets: [WEBWAIVER_KEY, WEBWAIVER_ENDPOINT], maxInstances: 1, memory: '256MiB', timeoutSeconds: 50 }, async () => {
  try { await _checkWaivers(WEBWAIVER_KEY.value().trim(), WEBWAIVER_ENDPOINT.value().trim()); } catch (e) { console.error('checkWaivers', (e && e.message) || e); }
  try { await interstate.nag(); } catch (e) { console.error('interstate nag', (e && e.message) || e); }   // sent 5 minutes ago, no answer
});
if (process.env.WAIVER_SELFTEST) exports.waiverSelfTest = { _nyToMs, _checkWaivers };

exports.fanoutPush = onRequest({ region: 'us-east1', secrets: [PUSH_FANOUT_KEY], maxInstances: 10, timeoutSeconds: 60, memory: '256MiB' }, async (req, res) => {
  try {
    if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
    const body = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) ? req.body
      : (() => { try { return JSON.parse(String(req.rawBody || '{}')); } catch (e) { return {}; } })();
    if (!body.k || String(body.k) !== PUSH_FANOUT_KEY.value()) { res.status(403).json({ ok: false, error: 'forbidden' }); return; }
    const list = Array.isArray(body.messages) ? body.messages.filter(m => m && m.token) : [];
    if (!list.length) { res.json({ ok: true, results: [] }); return; }
    if (list.length > 2000) { res.status(400).json({ ok: false, error: 'too many' }); return; }
    // Each message goes to Google exactly as the push server built it (same sound, vibration,
    // Android channel, links) - all phones in parallel, with this project's own credentials.
    const tok = await admin.app().options.credential.getAccessToken();
    const url = 'https://fcm.googleapis.com/v1/projects/' + (process.env.GCLOUD_PROJECT || 'cobc-dispatch') + '/messages:send';
    const results = new Array(list.length);
    const one = async (m, i) => {
      const message = { token: String(m.token) };
      if (m.data) message.data = Object.fromEntries(Object.entries(m.data).map(([k, v]) => [k, String(v)]));
      if (m.android) message.android = m.android;
      if (m.webpush) message.webpush = m.webpush;
      try {
        const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) });
        const t = r.ok ? '' : (await r.text()).slice(0, 300);
        results[i] = r.ok ? { ok: true } : { ok: false, code: r.status, error: t };
      } catch (e) { results[i] = { ok: false, code: 0, error: String(e && e.message || e).slice(0, 200) }; }
    };
    for (let i = 0; i < list.length; i += 100) await Promise.all(list.slice(i, i + 100).map((m, k) => one(m, i + k)));
    res.json({ ok: true, results });
  } catch (e) {
    console.error('fanoutPush', e);
    res.status(500).json({ ok: false, error: String(e && e.message || e).slice(0, 200) });
  }
});

// ── Backup alert path (owner, Dec 2026) ────────────────────────────────────────────────────
// Used by the app ONLY when the push server (Apps Script) could not be reached after all retries.
// Reads the phones' own alert addresses (pushTokens/{token}: unit, role, platform - written by
// each phone for itself, readable only here) and sends the alert straight to them through Firebase
// Cloud Messaging, in the same format the push server uses. Caller must be a signed-in member.
// Members' alert choices, personal wording and WhatsApp are not part of the backup.
//   POST { authToken, target: 'all'|'unit'|'units'|'dispatchers'|'topic', unit?, units?, topic?,
//          title, body, url?, urgent?, callId? }  ->  { ok, backup: true, sent, failed }
exports.backupPush = onRequest({ region: 'us-east1', cors: true, maxInstances: 5, timeoutSeconds: 60, memory: '256MiB' }, async (req, res) => {
  if (req.method === 'OPTIONS') { res.status(204).send(''); return; }
  if (req.method !== 'POST') { res.status(405).json({ ok: false, error: 'POST only' }); return; }
  try {
    const b = (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) ? req.body : {};
    let who;
    try { who = await admin.auth().verifyIdToken(String(b.authToken || '')); } catch (e) { res.status(401).json({ ok: false, error: 'sign in again' }); return; }
    if (who.authorized !== true) { res.status(403).json({ ok: false, error: 'not a member' }); return; }
    // Runaway guard: at most 40 backup sends per member per 10 minutes.
    const db = admin.firestore();
    const rl = db.collection('serverState').doc('backupPush_' + String(who.uid).replace(/[^A-Za-z0-9_-]/g, ''));
    const now = Date.now(); const rs = await rl.get(); const rd = rs.exists ? rs.data() : {};
    const fresh = !rd.start || now - rd.start > 10 * 60 * 1000;
    const n = fresh ? 0 : (rd.n || 0);
    if (n >= 40) { res.status(429).json({ ok: false, error: 'too many backup alerts' }); return; }
    await rl.set({ start: fresh ? now : rd.start, n: n + 1 }, { merge: true });

    const nu = u => String(u || '').trim().toUpperCase().replace(/^BC-?/, '').replace(/^0+(?=\d)/, '');
    const target = String(b.target || 'all');
    const units = new Set((Array.isArray(b.units) ? b.units : (b.unit ? [b.unit] : [])).map(nu).filter(Boolean));
    const topic = String(b.topic || '');
    // Alert guard (Dec 16 2026, same rules as AlertGuard.gs on the push server): admins, dispatchers and search
    // supervisors may send anything; other members only to staff (or a test to themselves), stamped if unfamiliar.
    if (!/admin|dispatch|search/.test(String(who.role || '').toLowerCase())) {
      const me = nu(who.unit), own = target === 'unit' && !!me && nu(b.unit) === me;
      const line = String(b.title || '') + ' ' + String(b.body || '');
      const named = new RegExp('BC-?0*' + me.replace(/[^A-Z0-9]/g, '') + '(?![0-9])', 'i').test(line);
      const known = /wants (to observe )?Call #|needs backup|is done|wants OFF|join the search|Car Shift Request/i.test(String(b.title || ''));
      let why = '';
      if (!own) {
        if (target !== 'units' && target !== 'dispatchers' && !(target === 'topic' && topic === 'admin')) why = 'member alert to ' + target;
        else if (target === 'units') {
          const ms = await db.collection('members').get(); const staff = new Set();
          ms.forEach(d => { const m = d.data() || {}; if (/admin|dispatch|search|equipment/i.test(String(m.status || '') + ' ' + String(m.role || ''))) { staff.add(nu(d.id)); if (m.id) staff.add(nu(m.id)); if (m.unit) staff.add(nu(m.unit)); } });
          // One non-staff name must not stop the alert: up to 3 are fine on a normal alert, else only they are dropped.
          if (ms.size >= 50) {
            const extra = [...units].filter(u => !staff.has(u));
            if (extra.length === units.size) why = 'sent to non-staff only';
            else if (extra.length > 3 || (extra.length && !(named && known))) extra.forEach(u => units.delete(u));
          }
        }
      }
      if (why) { console.warn('[guard] BLOCKED backupPush by BC-' + me + ': ' + why); res.status(403).json({ ok: false, blocked: true, error: 'Not allowed for your role' }); return; }
      if (!own && !(named && known)) b.body = String(b.body || '') + ' · Sent by BC-' + me;
    }
    const snap = await db.collection('pushTokens').get();
    const phones = [];
    snap.forEach(d => {
      const x = d.data() || {}; const u = nu(x.unit); const role = String(x.role || '').toLowerCase();
      let ok = false;
      if (target === 'all') ok = true;
      else if (target === 'unit' || target === 'units') ok = units.has(u);
      else if (target === 'dispatchers') ok = /admin|dispatch/.test(role);
      else if (target === 'topic') ok = topic === 'all' || (topic === 'admin' ? /admin/.test(role) : topic === 'dispatch' ? /admin|dispatch/.test(role) : false);
      if (ok) phones.push({ id: d.id, unit: u });
    });
    const title = String(b.title || 'COBC'); const text = String(b.body || ''); const link = String(b.url || '/cobc-dispatch/');
    const tok = await admin.app().options.credential.getAccessToken();
    const url = 'https://fcm.googleapis.com/v1/projects/' + (process.env.GCLOUD_PROJECT || 'cobc-dispatch') + '/messages:send';
    let sent = 0, failed = 0; const dead = [];
    const one = async (p, i) => {
      const message = { token: p.id,
        data: { title, body: text, url: link, urgent: String(b.urgent || 'false'), callId: String(b.callId || ''), tag: 'cobc-bk-' + now + '-' + i },
        android: { priority: 'HIGH', notification: { title, body: text, channel_id: 'cobc_alerts', icon: 'ic_stat_cobc', color: '#D4A93A', sound: 'default',
                   default_vibrate_timings: true, notification_priority: 'PRIORITY_MAX', visibility: 'PUBLIC' } },
        webpush: { headers: { Urgency: 'high' }, fcm_options: { link } } };
      try {
        const r = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + tok.access_token, 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) });
        if (r.ok) { sent++; return; }
        failed++; const t = await r.text();
        if (r.status === 404 || /UNREGISTERED|NotRegistered|registration token is not a valid/i.test(t)) dead.push(p.id);
      } catch (e) { failed++; }
    };
    for (let i = 0; i < phones.length; i += 100) await Promise.all(phones.slice(i, i + 100).map((p, k) => one(p, i + k)));
    for (const id of dead) { try { await db.collection('pushTokens').doc(id).delete(); } catch (e) {} }
    console.log('backupPush by ' + who.uid + ' target=' + target + ' phones=' + phones.length + ' sent=' + sent + ' failed=' + failed + ' removedDead=' + dead.length);
    res.json({ ok: true, backup: true, sent, failed });
  } catch (e) {
    console.error('backupPush', e);
    res.status(500).json({ ok: false, error: String(e && e.message || e).slice(0, 200) });
  }
});


// ── Chaverim Interstate API (interstate.js, Dec 2026) ──
const INTERSTATE_API_KEY = defineSecret('INTERSTATE_API_KEY');                  // from their Developer Portal (ic_…)
const INTERSTATE_CALLBACK_SECRET = defineSecret('INTERSTATE_CALLBACK_SECRET');  // signs what they send back to us
const interstate = require('./interstate')(admin, {
  norm: normUnit,
  role: async (unit) => { if (!(await members.on())) return null; const m = await members.byUnit(unit); return m ? m.role : ''; },
  key: () => String(INTERSTATE_API_KEY.value() || '').trim(), secret: () => String(INTERSTATE_CALLBACK_SECRET.value() || '').trim(),
  // Only the real project may ever talk to the real Interstate server.
  base: process.env.INTERSTATE_BASE || (process.env.GCLOUD_PROJECT === 'cobc-dispatch' ? 'https://dispatch.interstatechaverim.com' : 'https://interstate.invalid'),
});
exports.interstate = onRequest({ region: 'us-east1', cors: true, maxInstances: 5, timeoutSeconds: 60, memory: '256MiB', secrets: [INTERSTATE_API_KEY, INTERSTATE_CALLBACK_SECRET] }, interstate.http);
exports.interstateCallback = onRequest({ region: 'us-east1', maxInstances: 5, timeoutSeconds: 30, memory: '256MiB', secrets: [INTERSTATE_CALLBACK_SECRET] }, interstate.callback);

// First switch-on, done by hand: step 'look' = counts only; 'seed' = copy today's roles/emails/PINs and scramble; 'on' / 'off'.
// No web address: the owner's Firebase login writes serverState/authSetup {step} and syncMembers picks it up.
async function authSetup(step) {
  if (step === 'look') { const l = await svcPost({ action: 'svcMemberList' }), c = {}; (l.rows || []).forEach(r => { const t = String(r.typed || ''); const k = !t ? 'noPin' : members.pinProblem(t) === '' ? 'ok6' : require('./memberAuth').weak(t) ? 'easy' : 'otherLength'; (c[k] = c[k] || []).push(normUnit(r.unit)); }); return { ok: l.ok, rows: (l.rows || []).length, easy: c.easy || [], noPin: c.noPin || [], ok6: (c.ok6 || []).length, otherLength: (c.otherLength || []).length }; }
  if (step === 'seed') return (await members.on()) ? { ok: false, error: 'already on' } : members.sync({ seed: true });
  if (step === 'on' || step === 'off') { const q = await svcPost({ action: 'svcAuthMode', mode: step }); if (!q.ok) return q; await members.cfg().set({ mode: step, at: Date.now() }, { merge: true }); members.forget(); const w = step === 'on' ? await members.sync({ first: true }) : null; return { ok: true, mode: step, wiped: w && w.marks, skipped: w && w.skipped }; }
  if (step === 'sync') return members.sync();
  return { ok: false };
}
if (process.env.MEMBERAUTH_SELFTEST) exports.memberAuthSetup = async (req, res) => { res.json(await authSetup(req.body.step)); };
