// Daily limit against a local Netlify Blobs server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobsServer } from '@netlify/blobs/server';

test('blocks the visitor after DAILY_TEST_LIMIT tests, counts only successful ones, others unaffected', async () => {
  const blobs = new BlobsServer({ directory: mkdtempSync(join(tmpdir(), 'blobs-')), token: 'tok', port: 0 });
  const { port } = await blobs.start();
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: 'site', token: 'tok', edgeURL: `http://127.0.0.1:${port}`, uncachedEdgeURL: `http://127.0.0.1:${port}` })).toString('base64');

  let fail = false;
  const ai = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (fail) { res.writeHead(500); return res.end('{}'); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}' }] } }] }));
    });
  });
  await new Promise(r => ai.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { GEMINI_API_KEY: 'g', GEMINI_FALLBACK_MODELS: '', GEMINI_API_ENDPOINT: `http://127.0.0.1:${ai.address().port}`, DAILY_TEST_LIMIT: '2' });
  delete process.env.AI_PROVIDER; delete process.env.NVIDIA_API_KEY;

  const { default: handler } = await import('../netlify/functions/api.mjs');
  const gen = ip => handler(new Request('http://site/api/generate', { method: 'POST', body: '{"prompt":"ice","count":1}' }), { ip }).then(r => r.status);

  fail = true;
  assert.equal(await gen('1.1.1.1'), 503); // failed test is not counted
  fail = false;
  assert.equal(await gen('1.1.1.1'), 200);
  assert.equal(await gen('1.1.1.1'), 200);
  assert.equal(await gen('1.1.1.1'), 429);
  assert.equal(await gen('2.2.2.2'), 200);

  ai.close();
  await blobs.stop();
});
