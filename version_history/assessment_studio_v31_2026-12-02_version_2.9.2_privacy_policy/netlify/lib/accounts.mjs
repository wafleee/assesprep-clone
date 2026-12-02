// Accounts: optional sign-in (Google or an emailed code), saved tests, weak-area analysis and practice emails.
// Everything is stored in Netlify Blobs. A user's id is a hash of their email, so Google and email sign-in
// reach the same account.
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const env = name => process.env[name] || '';
const SESSION_DAYS = 30;
const CODE_MINUTES = 10;

export class AuthError extends Error {
  constructor(message, status = 401) { super(message); this.status = status; }
}

/* ---------- Storage ---------- */
let blobsModule = null;
export async function store(name) {
  blobsModule ||= await import('@netlify/blobs');
  return blobsModule.getStore({ name, consistency: 'strong' });
}
const getJson = async (s, key) => { const v = await s.get(key, { type: 'json' }); return v ?? null; };

/* ---------- Sessions ---------- */
const b64url = buf => Buffer.from(buf).toString('base64url');
export const uidFor = email => createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 32);
// SESSION_SECRET if it is set; otherwise a random secret made once and kept in Netlify Blobs.
let storedSecret = '';
export async function loadSecret() {
  if (env('SESSION_SECRET').length >= 16 || storedSecret) return;
  try {
    const s = await store('auth');
    let v = await s.get('session-secret');
    if (!v) { v = randomBytes(32).toString('hex'); await s.set('session-secret', v); v = (await s.get('session-secret')) || v; }
    storedSecret = v;
  } catch (e) { console.error(`[accounts] could not keep a session secret in Netlify Blobs: ${e.message}`); }
}
function secret() {
  const s = env('SESSION_SECRET').length >= 16 ? env('SESSION_SECRET') : storedSecret;
  if (s.length < 16) throw new AuthError('Accounts are not set up yet: SESSION_SECRET is missing in Netlify.', 503);
  return s;
}
export function signSession(user) {
  const payload = b64url(JSON.stringify({ uid: user.uid, email: user.email, name: user.name || '', exp: Date.now() + SESSION_DAYS * 864e5 }));
  const sig = b64url(createHmac('sha256', secret()).update(payload).digest());
  return `${payload}.${sig}`;
}
export function readSession(req) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const [payload, sig] = token.split('.');
  if (!payload || !sig) throw new AuthError('Please sign in.');
  const good = b64url(createHmac('sha256', secret()).update(payload).digest());
  if (sig.length !== good.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(good))) throw new AuthError('Your sign-in is no longer valid. Please sign in again.');
  const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
  if (!data.exp || data.exp < Date.now()) throw new AuthError('Your sign-in has expired. Please sign in again.');
  return data;
}

/* ---------- Email ---------- */
let transporter = null;
export const mailReady = () => !!(env('SMTP_USER') && env('SMTP_PASS')) || env('MAIL_TRANSPORT') === 'json';
export const sentMail = []; // used by tests with MAIL_TRANSPORT=json
export async function sendMail({ to, subject, text, html }) {
  if (!mailReady()) throw new AuthError('Email is not set up yet: SMTP_USER and SMTP_PASS are missing in Netlify.', 503);
  if (!transporter) {
    const nodemailer = (await import('nodemailer')).default;
    transporter = env('MAIL_TRANSPORT') === 'json'
      ? nodemailer.createTransport({ jsonTransport: true })
      : nodemailer.createTransport({ host: env('SMTP_HOST') || 'smtp.gmail.com', port: Number(env('SMTP_PORT') || 465), secure: true, auth: { user: env('SMTP_USER'), pass: env('SMTP_PASS') } });
  }
  const from = `"Assessment Studio" <${env('SMTP_FROM') || env('SMTP_USER') || 'test@example.com'}>`;
  const info = await transporter.sendMail({ from, to, subject, text, html });
  if (env('MAIL_TRANSPORT') === 'json') sentMail.push(JSON.parse(info.message));
  return info;
}
const siteUrl = () => (env('SITE_URL') || env('URL') || 'https://assessmentstudio.netlify.app').replace(/\/$/, '');
const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- Users ---------- */
async function upsertUser({ email, name }) {
  const users = await store('users');
  const uid = uidFor(email);
  const now = new Date().toISOString();
  const user = (await getJson(users, `u/${uid}`)) || { uid, email: String(email).trim().toLowerCase(), created: now, weeklyEmails: false };
  user.name = name || user.name || '';
  user.lastSeen = now;
  await users.setJSON(`u/${uid}`, user);
  return user;
}
const publicUser = u => ({ uid: u.uid, email: u.email, name: u.name, weeklyEmails: !!u.weeklyEmails });

/* ---------- Saved tests ---------- */
const pct = (s, m) => (m ? Math.round(s / m * 100) : 0);
function summarise(attempt, analysis) {
  const c = attempt.config || {};
  const max = (attempt.questions || []).reduce((s, q) => s + (Number(q.marks) || 0), 0);
  const score = (attempt.questions || []).reduce((s, q) => s + (Number(attempt.marks?.[q.id]?.score) || 0), 0);
  return {
    id: attempt.savedId,
    date: new Date(attempt.submittedAt || Date.now()).toISOString(),
    subject: c.subject || '', subjectName: c.subjectName || c.subject || 'Other',
    grade: Number(c.grade) || 0,
    unit: analysis?.unit || String(c.prompt || 'General').split(/[\n.:]/)[0].slice(0, 60) || 'General',
    topic: String(c.prompt || '').slice(0, 160),
    criteria: (c.criteria || []).map(x => x.letter).join(', ') || c.criterion || '',
    score, max, pct: pct(score, max), count: (attempt.questions || []).length,
    weaknesses: (analysis?.weaknesses || []).slice(0, 6),
    strengths: (analysis?.strengths || []).slice(0, 4),
    summary: analysis?.summary || '',
  };
}
const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    unit: { type: 'string' }, summary: { type: 'string' },
    weaknesses: { type: 'array', items: { type: 'string' } }, strengths: { type: 'array', items: { type: 'string' } },
  },
  required: ['unit', 'summary', 'weaknesses', 'strengths'],
};
async function analyse(attempt, callAI) {
  const c = attempt.config || {};
  const items = (attempt.questions || []).map(q => ({
    question: String(q.text || '').slice(0, 400), type: q.type, marks: q.marks,
    score: attempt.marks?.[q.id]?.score ?? 0, feedback: String(attempt.marks?.[q.id]?.feedback || '').slice(0, 300),
  }));
  const system = `You review a student's IB MYP ${c.subjectName || ''} practice test (Grade ${c.grade || ''}). Give:
- unit: the syllabus unit or chapter this test belongs to, as a short title (2 to 5 words), e.g. "Forces and Motion".
- weaknesses: up to 5 specific skills or concepts the student lost marks on, each a short phrase a teacher could build practice from, e.g. "Calculating density from mass and volume". Empty if they lost no marks.
- strengths: up to 3 things they did well, short phrases.
- summary: one or two sentences to the student, plain and encouraging.`;
  const { data } = await callAI({ system, user: JSON.stringify({ topic: c.prompt, items }), schema: ANALYSIS_SCHEMA, shape: '{"unit":"...","summary":"...","weaknesses":["..."],"strengths":["..."]}' });
  return {
    unit: String(data.unit || '').slice(0, 60),
    summary: String(data.summary || '').slice(0, 400),
    weaknesses: (Array.isArray(data.weaknesses) ? data.weaknesses : []).map(String).map(s => s.slice(0, 120)).filter(Boolean).slice(0, 5),
    strengths: (Array.isArray(data.strengths) ? data.strengths : []).map(String).map(s => s.slice(0, 120)).filter(Boolean).slice(0, 3),
  };
}
async function readIndex(attempts, uid) { return (await getJson(attempts, `idx/${uid}`)) || []; }

/* ---------- Routes ---------- */
secret.ok = () => { try { return secret().length >= 16; } catch { return false; } };
export function accountRoutes({ callAI, json }) {
  const routes = {
    // What the sign-in box can offer.
    '/auth/config': async () => json({ googleClientId: env('GOOGLE_CLIENT_ID'), emailLogin: mailReady(), ready: secret.ok() }),

    '/auth/google': async ({ body }) => {
      if (!env('GOOGLE_CLIENT_ID')) throw new AuthError('Google sign-in is not set up yet: GOOGLE_CLIENT_ID is missing in Netlify.', 503);
      const url = `${env('GOOGLE_TOKENINFO_URL') || 'https://oauth2.googleapis.com/tokeninfo'}?id_token=${encodeURIComponent(String(body.credential || ''))}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const info = await res.json().catch(() => ({}));
      if (!res.ok || info.aud !== env('GOOGLE_CLIENT_ID') || !['accounts.google.com', 'https://accounts.google.com'].includes(info.iss) || String(info.email_verified) !== 'true' || !info.email) {
        throw new AuthError('Google sign-in could not be confirmed. Please try again.');
      }
      if (Number(info.exp) * 1000 < Date.now()) throw new AuthError('Google sign-in expired. Please try again.');
      const user = await upsertUser({ email: info.email, name: info.name || info.given_name || '' });
      return json({ token: signSession(user), user: publicUser(user) });
    },

    '/auth/email-start': async ({ body }) => {
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new AuthError('Enter a valid email address.', 400);
      const codes = await store('auth');
      const key = `code/${uidFor(email)}`;
      const prev = await getJson(codes, key);
      if (prev && Date.now() - prev.sent < 30_000) throw new AuthError('A code was just sent. Wait 30 seconds before asking again.', 429);
      const recent = (prev?.history || []).filter(t => Date.now() - t < 3600_000);
      if (recent.length >= 5) throw new AuthError('Too many codes requested. Try again in an hour.', 429);
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      await codes.setJSON(key, { hash: createHash('sha256').update(`${email}:${code}`).digest('hex'), exp: Date.now() + CODE_MINUTES * 60_000, tries: 0, sent: Date.now(), history: [...recent, Date.now()] });
      await sendMail({
        to: email,
        subject: `Your Assessment Studio sign-in code: ${code}`,
        text: `Your sign-in code is ${code}. It works for ${CODE_MINUTES} minutes. If you didn't ask for it, ignore this email.`,
        html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#0f172a"><p>Your Assessment Studio sign-in code is</p><p style="font-size:30px;font-weight:700;letter-spacing:6px;color:#4338ca">${code}</p><p>It works for ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.</p></div>`,
      });
      return json({ sent: true });
    },

    '/auth/email-verify': async ({ body }) => {
      const email = String(body.email || '').trim().toLowerCase();
      const code = String(body.code || '').replace(/\D/g, '');
      const codes = await store('auth');
      const key = `code/${uidFor(email)}`;
      const rec = await getJson(codes, key);
      if (!rec || rec.exp < Date.now()) throw new AuthError('That code has expired. Ask for a new one.');
      if (rec.tries >= 5) throw new AuthError('Too many wrong codes. Ask for a new one.', 429);
      if (createHash('sha256').update(`${email}:${code}`).digest('hex') !== rec.hash) {
        await codes.setJSON(key, { ...rec, tries: rec.tries + 1 });
        throw new AuthError('That code is not right. Check the email and try again.');
      }
      await codes.delete(key);
      const user = await upsertUser({ email, name: '' });
      return json({ token: signSession(user), user: publicUser(user) });
    },

    '/me': async ({ session }) => {
      const user = await getJson(await store('users'), `u/${session.uid}`);
      if (!user) throw new AuthError('Your account was not found. Please sign in again.');
      return json({ user: publicUser(user), emailReady: mailReady() });
    },

    '/prefs': async ({ session, body }) => {
      const users = await store('users');
      const user = await getJson(users, `u/${session.uid}`);
      if (!user) throw new AuthError('Your account was not found.');
      if ('weeklyEmails' in body) user.weeklyEmails = !!body.weeklyEmails;
      await users.setJSON(`u/${session.uid}`, user);
      return json({ user: publicUser(user) });
    },

    // Save a finished test, with an AI note of its unit and what to improve.
    '/tests/save': async ({ session, body }) => {
      const attempt = body.attempt;
      if (!attempt || !Array.isArray(attempt.questions) || !attempt.questions.length) throw new AuthError('Nothing to save.', 400);
      const raw = JSON.stringify(attempt);
      if (raw.length > 4_000_000) throw new AuthError('This test is too large to save. Remove a drawing or two and try again.', 413);
      attempt.savedId ||= `${Date.now().toString(36)}${randomInt(0, 1e6).toString(36)}`;
      let analysis = null;
      try { analysis = await analyse(attempt, callAI); } catch (e) { console.error(`[tests] analysis failed: ${e.message}`); }
      const summary = summarise(attempt, analysis);
      const attempts = await store('attempts');
      await attempts.setJSON(`t/${session.uid}/${summary.id}`, { ...attempt, summary });
      const index = (await readIndex(attempts, session.uid)).filter(s => s.id !== summary.id);
      index.unshift(summary);
      await attempts.setJSON(`idx/${session.uid}`, index.slice(0, 1000));
      return json({ summary });
    },
    '/tests/list': async ({ session }) => json({ tests: await readIndex(await store('attempts'), session.uid) }),
    '/tests/get': async ({ session, body }) => {
      const t = await getJson(await store('attempts'), `t/${session.uid}/${String(body.id || '').replace(/[^a-z0-9]/gi, '')}`);
      if (!t) throw new AuthError('That test was not found.', 404);
      return json({ attempt: t });
    },
    '/tests/delete': async ({ session, body }) => {
      const id = String(body.id || '').replace(/[^a-z0-9]/gi, '');
      const attempts = await store('attempts');
      await attempts.delete(`t/${session.uid}/${id}`);
      await attempts.setJSON(`idx/${session.uid}`, (await readIndex(attempts, session.uid)).filter(s => s.id !== id));
      return json({ deleted: true });
    },
    // Deletes the account and every saved test.
    '/account/delete': async ({ session }) => {
      const attempts = await store('attempts');
      const { blobs } = await attempts.list({ prefix: `t/${session.uid}/` });
      for (const b of blobs) await attempts.delete(b.key);
      await attempts.delete(`idx/${session.uid}`);
      await (await store('users')).delete(`u/${session.uid}`);
      return json({ deleted: true });
    },
  };
  const open = new Set(['/auth/config', '/auth/google', '/auth/email-start', '/auth/email-verify']);
  return async (route, req, body) => {
    const fn = routes[route];
    if (!fn) return null;
    await loadSecret();
    const session = open.has(route) ? null : readSession(req);
    return fn({ session, body: body || {} });
  };
}

/* ---------- Weekly practice email ---------- */
export function weakestAreas(index, limit = 4) {
  const recent = index.filter(s => Date.now() - Date.parse(s.date) < 60 * 864e5).slice(0, 20);
  const bySubject = new Map();
  for (const s of recent) {
    const key = `${s.subjectName}|${s.grade}`;
    const e = bySubject.get(key) || { subjectName: s.subjectName, subject: s.subject, grade: s.grade, weaknesses: new Map(), tests: 0, pctSum: 0 };
    e.tests++; e.pctSum += s.pct;
    for (const w of s.weaknesses || []) e.weaknesses.set(w, (e.weaknesses.get(w) || 0) + 1);
    bySubject.set(key, e);
  }
  return [...bySubject.values()]
    .map(e => ({ ...e, avg: Math.round(e.pctSum / e.tests), top: [...e.weaknesses.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([w]) => w) }))
    .filter(e => e.top.length)
    .sort((a, b) => a.avg - b.avg);
}
export function practiceLink(area) {
  const q = new URLSearchParams({ practice: area.top.join('; '), subject: area.subject || '', grade: String(area.grade || '') });
  return `${siteUrl()}/?${q}`;
}
export async function sendWeeklyEmails({ dryRun = false } = {}) {
  const users = await store('users');
  const attempts = await store('attempts');
  const { blobs } = await users.list({ prefix: 'u/' });
  let sent = 0;
  for (const b of blobs) {
    const user = await getJson(users, b.key);
    if (!user?.weeklyEmails) continue;
    if (user.lastEmail && Date.now() - Date.parse(user.lastEmail) < 6 * 864e5) continue;
    const areas = weakestAreas(await readIndex(attempts, user.uid)).slice(0, 3);
    if (!areas.length) continue;
    const blocks = areas.map(a => `<h3 style="margin:18px 0 6px;color:#4338ca">${escHtml(a.subjectName)}, Grade ${escHtml(a.grade)} <span style="color:#64748b;font-weight:400">(average ${a.avg}%)</span></h3><ul>${a.top.map(w => `<li>${escHtml(w)}</li>`).join('')}</ul><p><a href="${escHtml(practiceLink(a))}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600">Practise these now</a></p>`).join('');
    if (!dryRun) {
      await sendMail({
        to: user.email,
        subject: `Your practice for this week: ${areas[0].top[0]}`,
        text: `Here is what to practise this week:\n\n${areas.map(a => `${a.subjectName} (Grade ${a.grade}):\n${a.top.map(w => `- ${w}`).join('\n')}\nPractise: ${practiceLink(a)}`).join('\n\n')}\n\nTo stop these emails, open Assessment Studio, click your account and turn off weekly practice emails.`,
        html: `<div style="font-family:Arial,sans-serif;font-size:15px;color:#0f172a;max-width:560px"><p>Hi${user.name ? ` ${escHtml(user.name.split(' ')[0])}` : ''},</p><p>Based on your recent tests, these are the skills worth practising this week.</p>${blocks}<p style="color:#64748b;font-size:13px;margin-top:24px">You get this because you turned on weekly practice emails. To stop them, open Assessment Studio, click your account and turn them off.</p></div>`,
      });
      user.lastEmail = new Date().toISOString();
      await users.setJSON(b.key, user);
    }
    sent++;
  }
  return sent;
}
