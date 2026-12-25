// Turns away AI assistants and AI crawlers that say who they are, so pasting the site's link into
// ChatGPT, Claude, Perplexity and similar tools gets "403 Forbidden" instead of the page.
// Search engines (Googlebot, Bingbot) and normal browsers are not affected.
// Bypass: set AI_BLOCK_KEY in Netlify, then send it as ?key=..., the x-site-key header or the
// as_key cookie (visiting once with ?key=... sets the cookie for 30 days).

export const AI_AGENTS = [
  'gptbot', 'chatgpt-user', 'oai-searchbot', 'chatgpt',
  'claudebot', 'claude-user', 'claude-searchbot', 'claude-web', 'anthropic-ai', 'anthropic',
  'perplexitybot', 'perplexity-user', 'perplexity',
  'ccbot', 'bytespider', 'meta-externalagent', 'meta-externalfetcher', 'facebookbot',
  'cohere-ai', 'cohere-training-data-crawler', 'mistralai-user', 'diffbot', 'youbot',
  'duckassistbot', 'ai2bot', 'timpibot', 'imagesiftbot', 'omgili', 'amazonbot',
  'google-cloudvertexbot', 'gemini-deep-research', 'novaact', 'manus-user',
];

export function isAiAgent(userAgent) {
  const ua = String(userAgent || '').toLowerCase();
  return AI_AGENTS.some(name => ua.includes(name));
}

const envKey = () => {
  try { return globalThis.Netlify?.env?.get('AI_BLOCK_KEY') || ''; } catch { return ''; }
};

export default async function aiBlock(request, context) {
  if (!isAiAgent(request.headers.get('user-agent'))) return;
  const key = envKey();
  if (key.length >= 8) {
    const url = new URL(request.url);
    const cookie = (request.headers.get('cookie') || '').split(/;\s*/).find(c => c.startsWith('as_key='))?.slice(7);
    const given = url.searchParams.get('key') || request.headers.get('x-site-key') || cookie;
    if (given === key) {
      const res = await context.next();
      if (url.searchParams.get('key') === key) res.headers.append('set-cookie', `as_key=${key}; Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax`);
      return res;
    }
  }
  return new Response('Automated AI access to Assessment Studio is not allowed.\n', {
    status: 403,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noai, noimageai' },
  });
}

export const config = { path: '/*', excludedPath: ['/robots.txt'] };
