// The AI blocker: AI assistants get 403, browsers and search engines don't, the key lets you through.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import aiBlock, { isAiAgent, config } from '../netlify/edge-functions/ai-block.js';

let key = '';
globalThis.Netlify = { env: { get: name => (name === 'AI_BLOCK_KEY' ? key : undefined) } };
beforeEach(() => { key = ''; });
const page = () => new Response('<html>site</html>', { headers: { 'content-type': 'text/html' } });
const run = (url, ua, headers = {}) => aiBlock(new Request(url, { headers: { 'user-agent': ua, ...headers } }), { next: async () => page() });

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
test('AI assistants and crawlers are blocked', async () => {
  for (const ua of [
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
    'Claude-User/1.0', 'Mozilla/5.0 (compatible; PerplexityBot/1.0)', 'Perplexity-User/1.0', 'CCBot/2.0', 'meta-externalagent/1.1',
  ]) {
    const res = await run('https://site/', ua);
    assert.equal(res?.status, 403, ua);
  }
});
test('browsers, search engines and test tools pass', async () => {
  for (const ua of [CHROME, 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'Mozilla/5.0 (compatible; bingbot/2.0)', 'curl/8.5.0', '']) {
    assert.equal(await run('https://site/', ua), undefined, ua);
  }
  assert.equal(isAiAgent(CHROME), false);
});
test('the key lets a blocked agent through and sets a cookie', async () => {
  key = 'our-secret-key-123';
  const ua = 'ChatGPT-User/1.0';
  assert.equal((await run('https://site/?key=wrong-key', ua)).status, 403);
  let res = await run('https://site/?key=our-secret-key-123', ua);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('set-cookie'), /as_key=our-secret-key-123/);
  assert.equal((await run('https://site/', ua, { cookie: 'x=1; as_key=our-secret-key-123' })).status, 200);
  assert.equal((await run('https://site/', ua, { 'x-site-key': 'our-secret-key-123' })).status, 200);
});
test('without a key set, no bypass works', async () => {
  assert.equal((await run('https://site/?key=', 'ClaudeBot/1.0')).status, 403);
});
test('runs on every page except robots.txt', () => {
  assert.equal(config.path, '/*');
  assert.deepEqual(config.excludedPath, ['/robots.txt']);
});
