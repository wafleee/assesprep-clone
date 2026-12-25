// Accounts: Google and email sign-in, saved tests with analysis, folders data, deletion and weekly emails.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobsServer } from '@netlify/blobs/server';

let blobs, fake, base, handler, accounts;
const google = { aud: 'client-123', iss: 'accounts.google.com', email: 'Student@Example.com', email_verified: 'true', name: 'Asha Student', exp: String(Math.floor(Date.now() / 1000) + 600) };
before(async () => {
  blobs = new BlobsServer({ directory: mkdtempSync(join(tmpdir(), 'blobs-')), token: 'tok', port: 0 });
  const { port } = await blobs.start();
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: 'site', token: 'tok', edgeURL: `http://127.0.0.1:${port}`, uncachedEdgeURL: `http://127.0.0.1:${port}` })).toString('base64');
  fake = http.createServer((req, res) => {
    let raw = ''; req.on('data', c => (raw += c)); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/tokeninfo')) {
        const t = new URL(req.url, 'http://x').searchParams.get('id_token');
        if (t === 'good') return res.end(JSON.stringify(google));
        if (t === 'other-app') return res.end(JSON.stringify({ ...google, aud: 'someone-else' }));
        res.statusCode = 400; return res.end('{"error":"invalid_token"}');
      }
      // Fake Gemini: the analysis of a saved test.
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"unit":"Forces and Motion","summary":"Good start.","weaknesses":["Calculating density","Units of pressure"],"strengths":["Newton\'s first law"]}' }] } }] }));
    });
  });
  await new Promise(r => fake.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fake.address().port}`;
  Object.assign(process.env, { GOOGLE_CLIENT_ID: 'client-123', SESSION_SECRET: 'a-long-test-secret-value', GOOGLE_TOKENINFO_URL: `${base}/tokeninfo`, MAIL_TRANSPORT: 'json', GEMINI_API_KEY: 'g', GEMINI_API_ENDPOINT: `${base}/gemini`, GEMINI_FALLBACK_MODELS: '', DAILY_TEST_LIMIT: '0', SITE_URL: 'https://site.test' });
  delete process.env.AI_PROVIDER; delete process.env.NVIDIA_API_KEY;
  handler = (await import('../netlify/functions/api.mjs')).default;
  accounts = await import('../netlify/lib/accounts.mjs');
});
after(async () => { fake.close(); await blobs.stop(); });

const call = async (path, body = {}, token) => {
  const res = await handler(new Request(`http://site/api${path}`, { method: 'POST', body: JSON.stringify(body), headers: token ? { authorization: `Bearer ${token}` } : {} }), {});
  return { status: res.status, data: await res.json() };
};
const attempt = (subject, grade, scores) => ({
  config: { subject, subjectName: subject === 'PHYSICS' ? 'Physics' : 'Maths', grade, prompt: 'Density and pressure', criteria: [{ letter: 'A' }] },
  questions: scores.map((_, k) => ({ id: String(k + 1), type: 'Long answer', text: `Q${k}`, marks: 4 })),
  answers: scores.map(() => ({ choices: [], html: 'x' })),
  marks: Object.fromEntries(scores.map((s, k) => [String(k + 1), { score: s, feedback: 'ok' }])),
  submittedAt: Date.now(),
});

let token;
test('config tells the page which sign-in options exist', async () => {
  const { data } = await call('/auth/config');
  assert.deepEqual(data, { googleClientId: 'client-123', emailLogin: true, ready: true });
});
test('Google sign-in: good token signs in, wrong app or bad token refused', async () => {
  assert.equal((await call('/auth/google', { credential: 'bad' })).status, 401);
  assert.equal((await call('/auth/google', { credential: 'other-app' })).status, 401);
  const { status, data } = await call('/auth/google', { credential: 'good' });
  assert.equal(status, 200);
  assert.equal(data.user.email, 'student@example.com');
  assert.equal(data.user.name, 'Asha Student');
  token = data.token;
});
test('pages that need an account refuse guests and tampered tokens', async () => {
  assert.equal((await call('/tests/list')).status, 401);
  const forged = token.replace(/.$/, c => (c === 'A' ? 'B' : 'A'));
  assert.equal((await call('/tests/list', {}, forged)).status, 401);
});
test('email sign-in: code emailed, wrong code refused, right code signs into the same account', async () => {
  accounts.sentMail.length = 0;
  assert.equal((await call('/auth/email-start', { email: 'not-an-email' })).status, 400);
  assert.equal((await call('/auth/email-start', { email: 'student@example.com' })).status, 200);
  assert.equal((await call('/auth/email-start', { email: 'student@example.com' })).status, 429, 'second code within 30 s refused');
  const mail = accounts.sentMail.at(-1);
  const code = /(\d{6})/.exec(mail.subject)[1];
  assert.equal(mail.to[0].address, 'student@example.com');
  assert.equal((await call('/auth/email-verify', { email: 'student@example.com', code: code === '000000' ? '111111' : '000000' })).status, 401);
  const { status, data } = await call('/auth/email-verify', { email: 'Student@example.com', code });
  assert.equal(status, 200);
  assert.equal(data.user.uid, accounts.uidFor('student@example.com'));
  assert.equal(data.user.name, 'Asha Student', 'same account as Google sign-in');
  assert.equal((await call('/auth/email-verify', { email: 'student@example.com', code })).status, 401, 'a code works once');
});
test('saving tests: analysis gives unit and weak areas; list, get, delete', async () => {
  const a = await call('/tests/save', { attempt: attempt('PHYSICS', 9, [1, 4, 2]) }, token);
  assert.equal(a.status, 200);
  assert.equal(a.data.summary.unit, 'Forces and Motion');
  assert.deepEqual(a.data.summary.weaknesses, ['Calculating density', 'Units of pressure']);
  assert.equal(a.data.summary.pct, 58);
  await call('/tests/save', { attempt: attempt('MATHS', 10, [4, 4]) }, token);
  const list = await call('/tests/list', {}, token);
  assert.deepEqual(list.data.tests.map(t => `${t.subjectName}/${t.grade}`), ['Maths/10', 'Physics/9']);
  const got = await call('/tests/get', { id: a.data.summary.id }, token);
  assert.equal(got.data.attempt.questions.length, 3);
  assert.equal(got.data.attempt.summary.unit, 'Forces and Motion');
  await call('/tests/delete', { id: list.data.tests[0].id }, token);
  assert.equal((await call('/tests/list', {}, token)).data.tests.length, 1);
});
test('weekly emails go only to students who turned them on, with practice links', async () => {
  accounts.sentMail.length = 0;
  assert.equal(await accounts.sendWeeklyEmails(), 0, 'off by default');
  const p = await call('/prefs', { weeklyEmails: true }, token);
  assert.equal(p.data.user.weeklyEmails, true);
  assert.equal(await accounts.sendWeeklyEmails(), 1);
  const mail = accounts.sentMail.at(-1);
  assert.match(mail.subject, /Calculating density/);
  assert.match(mail.html, /https:\/\/site\.test\/\?practice=Calculating\+density%3B\+Units\+of\+pressure&amp;subject=PHYSICS&amp;grade=9/);
  assert.equal(await accounts.sendWeeklyEmails(), 0, 'not twice in the same week');
});
test('delete account removes the user and every saved test', async () => {
  assert.equal((await call('/account/delete', {}, token)).status, 200);
  assert.equal((await call('/me', {}, token)).status, 401);
  const s = await accounts.store('attempts');
  assert.equal((await s.list({ prefix: `t/${accounts.uidFor('student@example.com')}/` })).blobs.length, 0);
});

test('without SESSION_SECRET a secret is made once and kept, so sign-in still works', async () => {
  const saved = process.env.SESSION_SECRET;
  delete process.env.SESSION_SECRET;
  try {
    assert.equal((await call('/auth/config')).data.ready, true);
    const { status, data } = await call('/auth/google', { credential: 'good' });
    assert.equal(status, 200);
    assert.equal((await call('/me', {}, data.token)).status, 200);
    const tampered = data.token.slice(0, -2) + (data.token.endsWith('AA') ? 'BB' : 'AA');
    assert.equal((await call('/me', {}, tampered)).status, 401);
  } finally { process.env.SESSION_SECRET = saved; }
});
