// Backend tests against fake Gemini and NVIDIA servers. Run with: npm test
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

let server, base, calls = [], script = [];
// Each queued step answers one request: { status, body, headers }.
before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null });
      const step = script.shift() || { status: 500, body: { error: { message: 'no scripted answer' } } };
      if (step.delay) return setTimeout(() => { if (!res.destroyed) { res.writeHead(step.status || 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(step.body)); } }, step.delay);
      res.writeHead(step.status || 200, { 'content-type': 'application/json', ...(step.headers || {}) });
      res.end(typeof step.body === 'string' ? step.body : JSON.stringify(step.body));
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  calls = []; script = [];
  for (const k of ['AI_PROVIDER', 'GEMINI_API_KEY', 'NVIDIA_API_KEY', 'GEMINI_MODEL', 'GEMINI_FALLBACK_MODELS', 'NVIDIA_MODEL', 'NVIDIA_FALLBACK_MODELS', 'ASSESSMENT_AI_ENABLED', 'DAILY_TEST_LIMIT', 'NVIDIA_VISION_MODEL']) delete process.env[k];
  process.env.GEMINI_API_ENDPOINT = `${base}/gemini`;
  process.env.NVIDIA_API_ENDPOINT = `${base}/nvidia`;
  process.env.GEMINI_FALLBACK_MODELS = '';
  process.env.DAILY_TEST_LIMIT = '0';
});

const { default: handler, _test } = await import('../netlify/functions/api.mjs');
const gemini = text => ({ body: { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] } });
const nvidia = (text, finish = 'stop') => ({ body: { choices: [{ message: { content: text }, finish_reason: finish }] } });
const config = { subject: 'PHYSICS', subjectName: 'Physics', grade: 10, criterion: 'A', criterionName: 'Knowing', prompt: 'Buoyancy', qtype: 'Mixed', difficulty: 'Mixed', count: 5 };
async function post(path, body) {
  const res = await handler(new Request(`http://site/api${path}`, { method: 'POST', body: JSON.stringify(body) }), {});
  return { status: res.status, data: await res.json() };
}

test('single-backslash LaTeX survives (\\frac is not a form feed)', () => {
  const raw = '{"questions":[{"type":"Long answer","text":"Find $\\frac{F}{A}$ when $\\theta = 30^\\circ$ and $a \\times b$, $\\beta$, $5\\,\\text{N}$","options":[],"correct":[],"marks":4,"explanation":"x"}]}';
  const q = _test.parseModelJson(raw).questions[0];
  assert.equal(q.text, 'Find $\\frac{F}{A}$ when $\\theta = 30^\\circ$ and $a \\times b$, $\\beta$, $5\\,\\text{N}$');
});

test('real escapes stay real, raw line breaks inside strings are repaired', () => {
  const raw = '{"questions":[{"text":"(a) one\\n(b) two\n| t | d |\n|---|---|\n| 0 | 1 |\tend \\"q\\" \\neq","options":[],"correct":[]}]}';
  const q = _test.parseModelJson(raw).questions[0];
  assert.equal(q.text, '(a) one\n(b) two\n| t | d |\n|---|---|\n| 0 | 1 |\tend "q" \\neq');
});

test('code fences, <think> blocks and an array root are accepted', () => {
  const raw = '<think>let me think {}</think>\nHere you go:\n```json\n[{"type":"MCQ","text":"Pick one option","options":["a","b"],"correct":[1]}]\n```';
  const d = _test.parseModelJson(raw);
  assert.equal(d.questions[0].text, 'Pick one option');
});

test('loose types, letter answers and option prefixes are normalised', () => {
  const n = _test.normalizeQuestion;
  let q = n({ type: 'Multiple choice', text: 'Which is a scalar quantity?', options: ['A. Force', 'B. Mass', 'C) Velocity', '(D) Weight'], correct: 'B' }, 0, 'Mixed');
  assert.deepEqual([q.type, q.options, q.correct], ['MCQ', ['Force', 'Mass', 'Velocity', 'Weight'], [1]]);
  q = n({ type: 'true/false', text: 'Density is mass per volume.', options: ['True', 'False'], correct: true }, 1, 'Mixed');
  assert.deepEqual([q.type, q.correct], ['True / False', [0]]);
  q = n({ type: 'Multiple select', text: 'Select all that apply here.', options: ['a', 'b', 'c', 'd'], correct: ['A', 'c'] }, 2, 'Mixed');
  assert.deepEqual([q.type, q.correct], ['MCQ Multiple', [0, 2]]);
  q = n({ type: 'Short answer', text: 'Explain why ships float.', options: [], correct: [] }, 3, 'Mixed');
  assert.equal(q.type, 'Long answer');
  q = n({ type: 'Long answer, MCQ, MCQ Multiple, True / False, Fill in the blanks', text: 'A ____ force acts upward.', options: [], correct: [] }, 4, 'Mixed');
  assert.equal(q.type, 'Long answer');
  q = n({ type: 'Fill in the blank', text: 'The ____ force acts upward.' }, 5, 'Mixed');
  assert.equal(q.type, 'Fill in the blanks');
  q = n({ type: 'MCQ', text: 'Pick the correct one', options: ['x', 'y'], correct: ['y'] }, 6, 'Mixed');
  assert.deepEqual(q.correct, [1]);
});

test('Gemini: sends JSON mode with schema to the right model', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  process.env.GEMINI_MODEL = 'gem-a';
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Explain upthrust on a floating boat.","options":[],"correct":[],"marks":4,"explanation":"..."}]}'));
  const { status, data } = await post('/generate', config);
  assert.equal(status, 200);
  assert.equal(calls[0].url, '/gemini/models/gem-a:generateContent');
  assert.equal(calls[0].headers['x-goog-api-key'], 'g-key');
  assert.equal(calls[0].body.generationConfig.responseMimeType, 'application/json');
  assert.ok(calls[0].body.generationConfig.responseJsonSchema);
  assert.equal(data.modelUsed, 'Gemini · gem-a');
});

test('Gemini: 400 on JSON mode retries the same model without it', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push({ status: 400, body: { error: { message: 'responseJsonSchema not supported' } } });
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Explain upthrust on a boat.","options":[],"correct":[]}]}'));
  const { status } = await post('/generate', config);
  assert.equal(status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.generationConfig.responseMimeType, undefined);
});

test('Gemini: cut-off answer gives a clear message', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push({ body: { candidates: [{ content: { parts: [{ text: '{"questions":[{"text":"Expl' }] }, finishReason: 'MAX_TOKENS' }] } });
  const { status, data } = await post('/generate', config);
  assert.equal(status, 502);
  assert.match(data.error, /cut off/);
});

test('NVIDIA: endpoint, Bearer key, model and JSON mode', async () => {
  process.env.AI_PROVIDER = 'nvidia';
  process.env.NVIDIA_API_KEY = 'nvapi-test';
  process.env.NVIDIA_MODEL = 'meta/llama-3.3-70b-instruct';
  script.push(nvidia('```json\n{"questions":[{"type":"MCQ","text":"Which is the unit of $\\rho$?","options":["A. kg/m^3","B. N","C. J","D. W"],"correct":["A"],"marks":1,"explanation":"density"}]}\n```'));
  const { status, data } = await post('/generate', config);
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(calls[0].url, '/nvidia/chat/completions');
  assert.equal(calls[0].headers.authorization, 'Bearer nvapi-test');
  assert.equal(calls[0].body.model, 'meta/llama-3.3-70b-instruct');
  assert.deepEqual(calls[0].body.response_format, { type: 'json_object' });
  assert.equal(data.questions[0].text, 'Which is the unit of $\\rho$?');
  assert.deepEqual(data.questions[0].options, ['kg/m^3', 'N', 'J', 'W']);
  assert.deepEqual(data.questions[0].correct, [0]);
});

test('NVIDIA: 400 on JSON mode drops response_format', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k';
  script.push({ status: 400, body: { detail: 'response_format not supported' } });
  script.push(nvidia('{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}'));
  const { status } = await post('/generate', config);
  assert.equal(status, 200);
  assert.equal(calls[1].body.response_format, undefined);
});

test('NVIDIA: 429 waits and retries the same model once', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k';
  script.push({ status: 429, headers: { 'retry-after': '1' }, body: { detail: 'Too Many Requests' } });
  script.push(nvidia('{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}'));
  const t = Date.now();
  const { status } = await post('/generate', config);
  assert.equal(status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.model, calls[0].body.model);
  assert.ok(Date.now() - t >= 900, 'waited before retrying');
});

test('NVIDIA: still limited -> next NVIDIA model -> Gemini backup', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k'; process.env.GEMINI_API_KEY = 'g';
  process.env.NVIDIA_MODEL = 'nv-a'; process.env.NVIDIA_FALLBACK_MODELS = 'nv-b';
  const busy = { status: 429, headers: { 'retry-after': '0' }, body: { detail: 'Too Many Requests' } };
  script.push(busy, busy, busy, busy, gemini('{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}'));
  const { status, data } = await post('/generate', config);
  assert.equal(status, 200);
  assert.deepEqual(calls.map(c => c.body.model || c.url), ['nv-a', 'nv-a', 'nv-b', 'nv-b', '/gemini/models/gemini-3.5-flash-lite:generateContent']);
  assert.match(data.modelUsed, /^Gemini/);
});

test('everyone busy -> friendly message', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k';
  for (let i = 0; i < 4; i++) script.push({ status: 429, headers: { 'retry-after': '0' }, body: {} });
  const { status, data } = await post('/generate', config);
  assert.equal(status, 503);
  assert.match(data.error, /^Lots of students are generating tests right now/);
});

test('bad primary key -> clear key error (and backup still tried)', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'bad'; process.env.GEMINI_API_KEY = 'g';
  script.push({ status: 401, body: { detail: 'Unauthorized' } });
  script.push({ status: 500, body: {} });
  const { status, data } = await post('/generate', config);
  assert.equal(status, 500);
  assert.match(data.error, /NVIDIA NIM API key was rejected. Check NVIDIA_API_KEY/);
  assert.equal(calls.length, 2);
});

test('default provider is Gemini; NVIDIA used when only its key is set', () => {
  process.env.GEMINI_API_KEY = 'g'; process.env.NVIDIA_API_KEY = 'n';
  assert.deepEqual(_test.providerChain().map(p => p.name), ['gemini', 'nvidia']);
  delete process.env.GEMINI_API_KEY;
  assert.deepEqual(_test.providerChain().map(p => p.name), ['nvidia']);
});

test('review keeps LaTeX and fills skipped results', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k';
  script.push(nvidia('{"results":[{"id":"1","score":3,"result":"Partially correct","feedback":"Use $F = \\rho g V$.","improvement":"Show units."}]}'));
  const { status, data } = await post('/review', { config, items: [{ id: '1', marks: 4, question: 'q', studentAnswer: 'a' }, { id: '2', marks: 2, question: 'q2', studentAnswer: 'b' }] });
  assert.equal(status, 200);
  assert.equal(data.results[0].feedback, 'Use $F = \\rho g V$.');
  assert.equal(data.results[1].feedback, 'The reviewer skipped this answer. Run the review again.');
});

test('daily limit is skipped cleanly when Netlify Blobs is unavailable', async () => {
  process.env.DAILY_TEST_LIMIT = '5'; process.env.GEMINI_API_KEY = 'g';
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}'));
  const res = await handler(new Request('http://site/api/generate', { method: 'POST', body: JSON.stringify(config), headers: { 'x-nf-client-connection-ip': '1.2.3.4' } }), { ip: '1.2.3.4' });
  assert.equal(res.status, 200);
});

test('AI switched off', async () => {
  process.env.ASSESSMENT_AI_ENABLED = 'false'; process.env.GEMINI_API_KEY = 'g';
  const { status, data } = await post('/generate', config);
  assert.equal(status, 503);
  assert.match(data.error, /switched off/);
});

test('multiple criteria: prompt lists them all and each question keeps a valid criterion', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Explain why a ship floats.","options":[],"correct":[],"criterion":"A"},{"type":"Long answer","text":"Plan an investigation into upthrust.","options":[],"correct":[],"criterion":"Criterion B"},{"type":"Long answer","text":"Evaluate a claim about density.","options":[],"correct":[],"criterion":"D"}]}'));
  const criteria = [{ letter: 'B', name: 'Inquiring and designing', description: 'Plan.' }, { letter: 'A', name: 'Knowing and understanding', description: 'Know.' }];
  const { status, data } = await post('/generate', { ...config, count: 3, criteria });
  assert.equal(status, 200);
  const userText = calls[0].body.contents[0].parts[0].text;
  assert.match(userText, /Criteria \(share the questions between them\):\n- A: Knowing and understanding\. Know\.\n- B: Inquiring and designing\. Plan\./);
  assert.match(calls[0].body.systemInstruction.parts[0].text, /share the questions out as evenly as possible/);
  assert.deepEqual(data.questions.map(q => q.criterion), ['A', 'B', '']);
});

test('single criterion (old request shape) still works and labels every question', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Explain why a ship floats.","options":[],"correct":[]}]}'));
  const { status, data } = await post('/generate', { ...config, criterion: 'C', criterionName: 'Processing', count: 1 });
  assert.equal(status, 200);
  assert.match(calls[0].body.contents[0].parts[0].text, /Criterion C: Processing\./);
  assert.equal(data.questions[0].criterion, 'C');
});

test('review with several criteria tells the marker to use each item\'s criterion', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push(gemini('{"results":[{"id":"1","score":1,"result":"Partially correct","feedback":"ok","improvement":"x"}]}'));
  const criteria = [{ letter: 'A', name: 'Knowing' }, { letter: 'C', name: 'Communicating' }];
  const { status } = await post('/review', { config: { ...config, criteria }, items: [{ id: '1', marks: 2, criterion: 'C', question: 'q', studentAnswer: 'a' }] });
  assert.equal(status, 200);
  assert.match(calls[0].body.systemInstruction.parts[0].text, /criteria A \(Knowing\), C \(Communicating\)\. Each item's "criterion"/);
  assert.match(calls[0].body.contents[0].parts[0].text, /"criterion":"C"/);
});

test('a test made in parts tells each part which aspect to cover', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Explain why a ship floats.","options":[],"correct":[]}]}'));
  const { status } = await post('/generate', { ...config, count: 3, part: 1, parts: 3 });
  assert.equal(status, 200);
  assert.match(calls[0].body.contents[0].parts[0].text, /part 2 of 3 of one test.*aspect 2\./s);
});

test('a slow model gives a clear timeout message inside the function time limit', async () => {
  process.env.FUNCTION_TIMEOUT_SECONDS = '10';
  const { default: fresh } = await import('../netlify/functions/api.mjs?slow');
  delete process.env.FUNCTION_TIMEOUT_SECONDS;
  process.env.GEMINI_API_KEY = 'g';
  script.push({ delay: 12000, body: {} });
  const t = Date.now();
  const res = await fresh(new Request('http://site/api/generate', { method: 'POST', body: JSON.stringify(config) }), {});
  const data = await res.json();
  assert.equal(res.status, 504);
  assert.match(data.error, /took too long/);
  assert.ok(Date.now() - t < 11000, `stopped after ${Date.now() - t} ms`);
});

test('NVIDIA: thinking switched off for reasoning models, dropped if the model rejects it', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k'; process.env.NVIDIA_MODEL = 'nvidia/nemotron-3.5-lightning-30b-a3b';
  script.push({ status: 400, body: { detail: 'unknown field chat_template_kwargs' } });
  script.push(nvidia('{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}'));
  const { status, data } = await post('/generate', config);
  assert.equal(status, 200);
  assert.deepEqual(calls[0].body.chat_template_kwargs, { enable_thinking: false, thinking: false });
  assert.match(calls[0].body.messages[0].content, /^\/no_think\n/);
  assert.equal(calls[1].body.chat_template_kwargs, undefined);
  assert.doesNotMatch(calls[1].body.messages[0].content, /no_think/);
  assert.equal(typeof data.ms, 'number');
});

test('a slow first model leaves time for the backup model', async () => {
  process.env.FUNCTION_TIMEOUT_SECONDS = '16';
  const { default: fresh } = await import('../netlify/functions/api.mjs?share');
  delete process.env.FUNCTION_TIMEOUT_SECONDS;
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k'; process.env.NVIDIA_MODEL = 'slow-model'; process.env.NVIDIA_FALLBACK_MODELS = 'fast-model';
  script.push({ delay: 20000, body: {} });
  script.push(nvidia('{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}'));
  const res = await fresh(new Request('http://site/api/generate', { method: 'POST', body: JSON.stringify(config) }), {});
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.match(data.modelUsed, /fast-model/);
});

test('plan: returns distinct focus points, spread over the topic', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push(gemini('{"focus":["Definition of a scalar quantity","Definition of a scalar quantity","Definition of momentum","Definition of specific latent heat","Definition of convection"]}'));
  const { status, data } = await post('/plan', { ...config, prompt: 'Definitions only from this syllabus: ...', count: 5 });
  assert.equal(status, 200);
  assert.deepEqual(data.focus, ['Definition of a scalar quantity', 'Definition of momentum', 'Definition of specific latent heat', 'Definition of convection']);
  assert.match(calls[0].body.systemInstruction.parts[0].text, /List every separate thing.*at least 5.*No two items may overlap/s);
  assert.ok(calls[0].body.generationConfig.responseJsonSchema.properties.focus);
});

test('generate with focus points writes one question per point', async () => {
  process.env.GEMINI_API_KEY = 'g';
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Define momentum.","options":[],"correct":[]},{"type":"Long answer","text":"Define convection.","options":[],"correct":[]}]}'));
  const { status } = await post('/generate', { ...config, count: 2, part: 1, parts: 4, focus: ['Definition of momentum', 'Definition of convection'] });
  assert.equal(status, 200);
  const u = calls[0].body.contents[0].parts[0].text;
  assert.match(u, /one question for each focus point below[\s\S]*1\. Definition of momentum\n2\. Definition of convection/);
  assert.doesNotMatch(u, /split the topic/);
});

test('plan: a long list is thinned evenly from start to end', async () => {
  process.env.GEMINI_API_KEY = 'g';
  const items = Array.from({ length: 20 }, (_, k) => `Definition of item ${k + 1}`);
  script.push(gemini(JSON.stringify({ focus: items })));
  const { data } = await post('/plan', { ...config, count: 5 });
  assert.deepEqual(data.focus, ['Definition of item 1', 'Definition of item 5', 'Definition of item 9', 'Definition of item 13', 'Definition of item 17']);
});

const PIC = Buffer.from('fake-jpeg-bytes-for-a-drawing-of-a-cell').toString('base64');
const picItem = { id: '3', marks: 4, question: 'Draw a plant cell', studentAnswer: 'Here it is [Figure 1: drawing]', images: [{ label: 'figure 1', mime: 'image/jpeg', data: PIC }] };
const marked = JSON.stringify({ results: [{ id: '3', score: 3, result: 'Partially correct', feedback: 'The drawing shows a cell wall and nucleus.', improvement: 'Label the chloroplasts.' }] });

test('review: Gemini is shown the drawing and told to mark it', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  script.push(gemini(marked));
  const { status, data } = await post('/review', { config, items: [picItem] });
  assert.equal(status, 200);
  assert.equal(data.figuresChecked, true);
  const body = calls[0].body;
  const parts = body.contents[0].parts;
  assert.deepEqual(parts.at(-1), { inlineData: { mimeType: 'image/jpeg', data: PIC } });
  assert.match(parts.at(-2).text, /Item 3, figure 1/);
  assert.match(body.systemInstruction.parts[0].text, /Look at each picture carefully/);
  assert.ok(!parts[0].text.includes(PIC), 'picture is not pasted into the text');
});

test('review: NVIDIA marks pictures with its vision model as an image_url', async () => {
  process.env.AI_PROVIDER = 'nvidia';
  process.env.NVIDIA_API_KEY = 'n-key';
  process.env.NVIDIA_MODEL = 'text/model';
  process.env.NVIDIA_VISION_MODEL = 'meta/vision-model';
  script.push(nvidia(marked));
  const { data } = await post('/review', { config, items: [picItem] });
  assert.equal(data.figuresChecked, true);
  assert.equal(calls[0].body.model, 'meta/vision-model');
  const content = calls[0].body.messages[1].content;
  assert.equal(content.at(-1).image_url.url, `data:image/jpeg;base64,${PIC}`);
});

test('review: if no picture model works, the words are still marked', async () => {
  process.env.AI_PROVIDER = 'nvidia';
  process.env.NVIDIA_API_KEY = 'n-key';
  process.env.NVIDIA_MODEL = 'text/model';
  process.env.NVIDIA_VISION_MODEL = 'meta/vision-model';
  script.push({ status: 404, body: { detail: 'model not found' } }, nvidia(marked));
  const { status, data } = await post('/review', { config, items: [picItem] });
  assert.equal(status, 200);
  assert.equal(data.figuresChecked, false);
  assert.equal(calls[1].body.model, 'text/model');
  assert.equal(typeof calls[1].body.messages[1].content, 'string');
  assert.match(calls[1].body.messages[0].content, /could not be checked/);
});

test('review: bad picture data is dropped', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  script.push(gemini(marked));
  await post('/review', { config, items: [{ ...picItem, images: [{ mime: 'text/html', data: PIC }, { mime: 'image/png', data: '<script>' }] }] });
  assert.equal(calls[0].body.contents[0].parts.length, 1);
});

const irrational = { id: '1', type: 'MCQ', text: 'Which of the following numbers is irrational?', options: ['100', '0.12121212', '3.14159', '0.3333'], correct: [2], explanation: '3.14159 terminates, so it is rational.' };
const chk = (id, optionCorrect, explanation = 'Worked solution.', newOptions = [], newCorrect = []) => ({ id, working: '…', optionCorrect, explanation, newOptions, newCorrect });
test('check: no correct option -> rewrite is judged again and used', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  script.push(gemini(JSON.stringify({ checks: [chk('1', [false, false, false, false], '$\\sqrt{2}$ cannot be written as a fraction; the others can.', ['100', '0.12121212', '$\\sqrt{2}$', '0.3333'], [2])] })));
  script.push(gemini(JSON.stringify({ checks: [chk('1', [false, false, true, false], '$\\sqrt{2}$ is irrational because it cannot be written as a fraction of integers. 100, 0.1212… and 0.3333 can.')] })));
  const { status, data } = await post('/check', { subjectName: 'Maths', grade: 9, questions: [irrational, { id: '2', type: 'Long answer', text: 'Explain', options: [], correct: [] }] });
  assert.equal(status, 200);
  assert.equal(data.checked, 1, 'only choice questions are checked');
  assert.deepEqual(data.questions, [{ id: '1', options: ['100', '0.12121212', '$\\sqrt{2}$', '0.3333'], correct: [2], explanation: '$\\sqrt{2}$ is irrational because it cannot be written as a fraction of integers. 100, 0.1212… and 0.3333 can.' }]);
  assert.match(calls[0].body.systemInstruction.parts[0].text, /3\.14159 or 1\.41421356 is rational/);
  assert.doesNotMatch(JSON.stringify(calls[0].body.contents), /"correct"/, 'the checker does not see the marked answer');
});
test('check: moving the mark alone cannot fix a question with no right answer', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  // The live failure: the model said all options are rational but only moved the mark.
  script.push(gemini(JSON.stringify({ checks: [chk('1', [false, false, false, false], 'All are rational.', [], [3])] })));
  const { data } = await post('/check', { questions: [irrational] });
  assert.deepEqual(data.questions, [{ id: '1', remove: true }]);
});
test('check: a rewrite that still fails the second judging removes the question', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  script.push(gemini(JSON.stringify({ checks: [chk('1', [false, false, false, false], 'x', ['100', '0.12', '1.4142', '0.3333'], [2])] })));
  script.push(gemini(JSON.stringify({ checks: [chk('1', [false, false, false, false])] })));
  const { data } = await post('/check', { questions: [irrational] });
  assert.equal(data.removed, 1);
});
test('check: a wrong mark is moved to the option judged correct; right answers are left alone', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  const q4 = { id: '4', type: 'MCQ', text: 'What is $2^3$?', options: ['6', '8', '9', '5'], correct: [0], explanation: '' };
  const q5 = { id: '5', type: 'True / False', text: 'Zero is even.', options: ['True', 'False'], correct: [0], explanation: 'keep' };
  script.push(gemini(JSON.stringify({ checks: [chk('4', [false, true, false, false], '$2^3 = 2 \\times 2 \\times 2 = 8$.'), chk('5', [true, false])] })));
  const { data } = await post('/check', { questions: [q4, q5] });
  assert.deepEqual(data.questions, [{ id: '4', options: ['6', '8', '9', '5'], correct: [1], explanation: '$2^3 = 2 \\times 2 \\times 2 = 8$.' }]);
});
test('check: explanations that talk about indexes are not shown to students', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  const q4 = { id: '4', type: 'MCQ', text: 'What is $2^3$?', options: ['6', '8', '9', '5'], correct: [0], explanation: 'Original.' };
  script.push(gemini(JSON.stringify({ checks: [chk('4', [false, true, false, false], 'The correct option is changed to index 1.')] })));
  const { data } = await post('/check', { questions: [q4] });
  assert.equal(data.questions[0].explanation, 'Original.');
});
test('check: unusable judgements leave questions as written', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  script.push(gemini(JSON.stringify({ checks: [chk('1', [true, false])] }))); // wrong length
  const { data } = await post('/check', { questions: [irrational] });
  assert.deepEqual(data.questions, []);
});
test('generation prompt asks for correct answers and exact values', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  script.push(gemini(JSON.stringify({ questions: [{ type: 'MCQ', text: 'Which is irrational?', options: ['1', '$\\pi$', '2', '3'], correct: [1], marks: 1, explanation: '' }] })));
  await post('/generate', { ...config, count: 1 });
  const sys = calls[0].body.systemInstruction.parts[0].text;
  assert.match(sys, /Correctness comes first/);
  assert.match(sys, /3\.14159 is rational, \$\\pi\$ is not/);
  assert.match(sys, /start with a command term/);
  assert.match(sys, /Rationalise the denominator of/);
  assert.match(sys, /full worked solution written for the student/);
});
test('check: prefers Gemini when both keys are set, CHECK_PROVIDER can change it', async () => {
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'n'; process.env.GEMINI_API_KEY = 'g';
  const q4 = { id: '4', type: 'MCQ', text: 'What is $2^3$?', options: ['6', '8', '9', '5'], correct: [1], explanation: '' };
  script.push(gemini(JSON.stringify({ checks: [chk('4', [false, true, false, false])] })));
  await post('/check', { questions: [q4] });
  assert.match(calls[0].url, /^\/gemini\//);
  process.env.CHECK_PROVIDER = 'nvidia';
  script.push(nvidia(JSON.stringify({ checks: [chk('4', [false, true, false, false])] })));
  await post('/check', { questions: [q4] });
  assert.match(calls[1].url, /^\/nvidia\//);
  delete process.env.CHECK_PROVIDER;
});

test('a slow model gets company: the backup starts early and the first good answer wins', async () => {
  process.env.FUNCTION_TIMEOUT_SECONDS = '26'; // budget 23 s, backup starts after about 9 s
  const { default: fresh } = await import('../netlify/functions/api.mjs?hedge');
  delete process.env.FUNCTION_TIMEOUT_SECONDS;
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k'; process.env.NVIDIA_MODEL = 'slow-model'; process.env.GEMINI_API_KEY = 'g';
  script.push({ delay: 30000, body: {} });
  script.push(gemini('{"questions":[{"type":"Long answer","text":"Explain why ice floats.","options":[],"correct":[]}]}'));
  const t = Date.now();
  const res = await fresh(new Request('http://site/api/generate', { method: 'POST', body: JSON.stringify(config) }), {});
  const data = await res.json();
  assert.equal(res.status, 200, JSON.stringify(data));
  assert.match(data.modelUsed, /Gemini/);
  const took = Date.now() - t;
  assert.ok(took > 8000 && took < 12000, `answered after ${took} ms`);
  assert.match(calls[0].url, /^\/nvidia\//);
  assert.match(calls[1].url, /^\/gemini\//);
});

test('a retired model (HTTP 410) is skipped; if the rest time out, the browser is told to retry in parts', async () => {
  process.env.FUNCTION_TIMEOUT_SECONDS = '10';
  const { default: fresh } = await import('../netlify/functions/api.mjs?retired');
  delete process.env.FUNCTION_TIMEOUT_SECONDS;
  process.env.AI_PROVIDER = 'nvidia'; process.env.NVIDIA_API_KEY = 'k'; process.env.NVIDIA_MODEL = 'old-model'; process.env.NVIDIA_FALLBACK_MODELS = 'slow-model';
  script.push({ status: 410, body: { detail: "The model 'old-model' has reached its end of life" } });
  script.push({ delay: 20000, body: {} });
  const res = await fresh(new Request('http://site/api/generate', { method: 'POST', body: JSON.stringify(config) }), {});
  const data = await res.json();
  assert.equal(res.status, 504, JSON.stringify(data));
  assert.match(data.error, /HTTP 410/);
});

test('bare LaTeX gets $...$; money and existing maths are left alone', () => {
  const f = _test.fixBareLatex;
  assert.equal(f('\\pi'), '$\\pi$');
  assert.equal(f('4.5 \\times 10^6'), '$4.5 \\times 10^6$');
  assert.equal(f('0.\\overline{3}'), '$0.\\overline{3}$');
  assert.equal(f('x = \\frac{a}{b} here'), 'x = $\\frac{a}{b}$ here');
  assert.equal(f('Costs \\$5 and \\$10'), 'Costs \\$5 and \\$10');
  assert.equal(f('Already $\\frac{1}{2}$ fine'), 'Already $\\frac{1}{2}$ fine');
  assert.equal(f('plain text'), 'plain text');
});

test('a written question that came with options keeps them in its text', () => {
  const q = _test.normalizeQuestion({ type: 'Long answer', text: 'State which of the following numbers is irrational.', options: ['0.25', '0.333…', '2.5', '0.1010010001…'], correct: [] }, 0, 'Mixed');
  assert.equal(q.type, 'Long answer');
  assert.deepEqual(q.options, []);
  assert.equal(q.text, 'State which of the following numbers is irrational.\n\nA. 0.25\nB. 0.333…\nC. 2.5\nD. 0.1010010001…');
});

test('check: options written as bare LaTeX are shown as maths', async () => {
  process.env.GEMINI_API_KEY = 'g-key';
  script.push(gemini(JSON.stringify({ checks: [chk('1', [false, false, false, false], 'x', ['100', '0.12121212', '\\pi', '0.3333'], [2])] })));
  script.push(gemini(JSON.stringify({ checks: [chk('1', [false, false, true, false], 'Only \\pi is irrational.')] })));
  const { data } = await post('/check', { questions: [irrational] });
  assert.deepEqual(data.questions[0].options, ['100', '0.12121212', '$\\pi$', '0.3333']);
  assert.equal(data.questions[0].explanation, 'Only $\\pi$ is irrational.');
});
