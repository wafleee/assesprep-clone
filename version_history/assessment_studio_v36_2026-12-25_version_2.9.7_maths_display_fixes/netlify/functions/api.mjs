import { createHash } from 'node:crypto';
import { accountRoutes } from '../lib/accounts.mjs';

// Netlify cuts a function off after its time limit (26 s on many plans; set FUNCTION_TIMEOUT_SECONDS if yours
// allows more). Stop a little before it, so the student gets a clear message instead of a gateway timeout.
const FUNCTION_TIMEOUT_MS = (Number(process.env.FUNCTION_TIMEOUT_SECONDS) || 26) * 1000;
const TOTAL_BUDGET_MS = Math.max(8000, FUNCTION_TIMEOUT_MS - 3000);
const PER_MODEL_TIMEOUT_MS = TOTAL_BUDGET_MS;
// After a "too many requests" answer, wait this long (at most) and try the same model once more.
const RATE_LIMIT_WAIT_MS = 2500;
const MAX_OUTPUT_TOKENS = 8192;

const QUESTION_TYPES = ['Long answer', 'MCQ', 'MCQ Multiple', 'True / False', 'Fill in the blanks', 'Question with sub-parts'];
const CHOICE_TYPES = ['MCQ', 'MCQ Multiple', 'True / False'];
const LANGUAGE_SUBJECTS = ['HINDI', 'SPANISH', 'FRENCH'];
const BUSY_MESSAGE = 'Lots of students are generating tests right now. Wait a minute and try again.';

const QUESTIONS_SCHEMA = {
  type: 'object',
  properties: {
    questions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: QUESTION_TYPES },
          text: { type: 'string', description: 'Complete student-facing question. Use $...$ for maths and Markdown tables for data.' },
          options: { type: 'array', items: { type: 'string' }, description: 'Answer options for MCQ, MCQ Multiple and True / False. Empty for written questions.' },
          correct: { type: 'array', items: { type: 'integer' }, description: 'Zero-based indexes of the correct options. Empty for written questions.' },
          marks: { type: 'integer', minimum: 1, maximum: 12 },
          explanation: { type: 'string', description: 'Worked answer or mark scheme.' },
          criterion: { type: 'string', description: 'Letter of the IB criterion this question targets, e.g. "A".' },
        },
        required: ['type', 'text', 'options', 'correct', 'marks', 'explanation'],
      },
    },
  },
  required: ['questions'],
};

const PLAN_SCHEMA = {
  type: 'object',
  properties: { focus: { type: 'array', items: { type: 'string' }, description: 'One distinct thing to test per question.' } },
  required: ['focus'],
};
const PLAN_SHAPE = '{"focus":["...","..."]}';

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          score: { type: 'number', minimum: 0 },
          result: { type: 'string', enum: ['Correct', 'Partially correct', 'Needs improvement', 'Not answered'] },
          feedback: { type: 'string' },
          improvement: { type: 'string' },
        },
        required: ['id', 'score', 'result', 'feedback', 'improvement'],
      },
    },
  },
  required: ['results'],
};

const CHECK_SCHEMA = {
  type: 'object',
  properties: {
    checks: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          working: { type: 'string' },
          optionCorrect: { type: 'array', items: { type: 'boolean' } },
          explanation: { type: 'string' },
          newOptions: { type: 'array', items: { type: 'string' } },
          newCorrect: { type: 'array', items: { type: 'integer' } },
        },
        required: ['id', 'working', 'optionCorrect', 'explanation', 'newOptions', 'newCorrect'],
      },
    },
  },
  required: ['checks'],
};
const CHECK_SHAPE = '{"checks":[{"id":"1","working":"option by option: ...","optionCorrect":[false,true,false,false],"explanation":"...","newOptions":[],"newCorrect":[]}]}';

// Shown to models that have no schema mode (NVIDIA NIM), and to Gemini when it falls back to plain text.
const QUESTIONS_SHAPE = `{"questions":[{"type":"one of: ${QUESTION_TYPES.join(' | ')}","text":"...","options":["..."],"correct":[0],"marks":4,"explanation":"...","criterion":"A"}]}`;
const REVIEW_SHAPE = '{"results":[{"id":"1","score":2,"result":"Correct | Partially correct | Needs improvement | Not answered","feedback":"...","improvement":"..."}]}';

class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const list = value => String(value || '').split(',').map(s => s.trim()).filter(Boolean);

/* ---------- Providers ---------- */

function providerSettings(name) {
  if (name === 'nvidia') {
    return {
      name: 'nvidia',
      label: 'NVIDIA NIM',
      keyVar: 'NVIDIA_API_KEY',
      apiKey: process.env.NVIDIA_API_KEY,
      endpoint: (process.env.NVIDIA_API_ENDPOINT || 'https://integrate.api.nvidia.com/v1').replace(/\/$/, ''),
      models: [...new Set([...list(process.env.NVIDIA_MODEL || 'meta/llama-3.3-70b-instruct'), ...list(process.env.NVIDIA_FALLBACK_MODELS)])],
      // Models that can look at pictures, used to mark drawings and graphs. "off" leaves NVIDIA out of picture marking.
      visionModels: /^(off|none|false)$/i.test(process.env.NVIDIA_VISION_MODEL || '') ? [] : list(process.env.NVIDIA_VISION_MODEL || 'meta/llama-3.2-90b-vision-instruct'),
    };
  }
  return {
    name: 'gemini',
    label: 'Gemini',
    keyVar: 'GEMINI_API_KEY',
    apiKey: process.env.GEMINI_API_KEY,
    endpoint: (process.env.GEMINI_API_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, ''),
    models: [...new Set([...list(process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'), ...list(process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.8-flash')])],
  };
}

// Providers that can read pictures, each limited to its picture-reading models.
function visionChain() {
  return providerChain().filter(p => p.apiKey).map(p => (p.name === 'nvidia' ? { ...p, models: p.visionModels } : p)).filter(p => p.models.length);
}

function activeProviderName() {
  const wanted = String(process.env.AI_PROVIDER || '').trim().toLowerCase();
  if (wanted === 'nvidia' || wanted === 'gemini') return wanted;
  // No choice made: use whichever key is set, preferring Gemini.
  return !process.env.GEMINI_API_KEY && process.env.NVIDIA_API_KEY ? 'nvidia' : 'gemini';
}

// The chosen provider first, then the other one as a backup if it has a key.
function providerChain() {
  const active = activeProviderName();
  const backup = active === 'gemini' ? 'nvidia' : 'gemini';
  return [providerSettings(active), providerSettings(backup)].filter((p, i) => i === 0 || p.apiKey);
}

class ProviderError extends Error {
  constructor(message, { status = 0, retryAfterMs = 0, kind = 'error' } = {}) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.kind = kind; // 'busy' | 'auth' | 'truncated' | 'unreadable' | 'timeout' | 'error'
  }
}

function retryAfterMs(res) {
  const s = Number(res.headers.get('retry-after'));
  return Number.isFinite(s) && s > 0 ? s * 1000 : 0;
}

async function httpFailure(res, raw) {
  let detail = '';
  try { const d = JSON.parse(raw); detail = d.error?.message || d.detail || d.message || (typeof d.error === 'string' ? d.error : ''); } catch {}
  const status = res.status;
  const kind = status === 401 || status === 403 ? 'auth' : status === 429 || status === 503 || status === 502 || status === 504 ? 'busy' : 'error';
  return new ProviderError(`HTTP ${status}${detail ? ` (${String(detail).slice(0, 120)})` : ''}`, { status, retryAfterMs: retryAfterMs(res), kind });
}

async function callGemini(ps, model, request, timeoutMs, jsonMode) {
  const { system, user, schema, shape, images = [] } = request;
  const generationConfig = { maxOutputTokens: MAX_OUTPUT_TOKENS };
  if (jsonMode) Object.assign(generationConfig, { responseMimeType: 'application/json', responseJsonSchema: schema });
  // Lite models default to minimal thinking; larger ones default to medium, which is slow.
  if (!/lite/i.test(model)) generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
  const res = await fetch(`${ps.endpoint}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': ps.apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: jsonMode ? system : `${system}\n\nReturn only JSON in this shape, with no other text:\n${shape}` }] },
      contents: [{ role: 'user', parts: [{ text: user }, ...images.flatMap(im => [{ text: im.label }, { inlineData: { mimeType: im.mime, data: im.data } }])] }],
      generationConfig,
    }),
    signal: request.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), request.signal]) : AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  if (!res.ok) throw await httpFailure(res, raw);
  let data;
  try { data = JSON.parse(raw); } catch { throw new ProviderError('unreadable response', { kind: 'unreadable' }); }
  const cand = data.candidates?.[0];
  if (!cand) throw new ProviderError(`no answer${data.promptFeedback?.blockReason ? ` (blocked: ${data.promptFeedback.blockReason})` : ''}`);
  const text = cand.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('') || '';
  return { text, truncated: cand.finishReason === 'MAX_TOKENS' };
}

// NVIDIA NIM (and other OpenAI-compatible APIs).
// Reasoning models (Nemotron, DeepSeek, Qwen) "think" silently before answering, which can take longer than
// Netlify allows. Ask them not to; NVIDIA_THINKING=on turns this off.
const thinkingOff = () => String(process.env.NVIDIA_THINKING || '').toLowerCase() !== 'on';

async function callOpenAICompatible(ps, model, request, timeoutMs, jsonMode) {
  const { system, user, shape, images = [] } = request;
  const noThink = jsonMode && thinkingOff() && /nemotron|qwen/i.test(model) ? '/no_think\n' : '';
  const body = {
    model,
    messages: [
      { role: 'system', content: `${noThink}${system}\n\nReturn only JSON in this shape, with no other text and no Markdown code fence:\n${shape}` },
      { role: 'user', content: images.length ? [{ type: 'text', text: user }, ...images.flatMap(im => [{ type: 'text', text: im.label }, { type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.data}` } }])] : user },
    ],
    temperature: 0.6,
    max_tokens: MAX_OUTPUT_TOKENS,
    stream: false,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };
  // Extra request settings are only sent on the first try; a model that rejects them is asked again without them.
  if (jsonMode && thinkingOff()) body.chat_template_kwargs = { enable_thinking: false, thinking: false };
  const res = await fetch(`${ps.endpoint}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${ps.apiKey}` },
    body: JSON.stringify(body),
    signal: request.signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), request.signal]) : AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  if (!res.ok) throw await httpFailure(res, raw);
  let data;
  try { data = JSON.parse(raw); } catch { throw new ProviderError('unreadable response', { kind: 'unreadable' }); }
  const choice = data.choices?.[0];
  if (!choice) throw new ProviderError('no answer');
  return { text: String(choice.message?.content || ''), truncated: choice.finish_reason === 'length' };
}

async function callModel(ps, model, request, timeoutMs) {
  const fn = ps.name === 'nvidia' ? callOpenAICompatible : callGemini;
  try {
    return await fn(ps, model, request, timeoutMs, true);
  } catch (e) {
    // Some models reject JSON mode with HTTP 400. Ask again without it; the prompt still asks for JSON.
    if (e instanceof ProviderError && e.status === 400) return await fn(ps, model, request, timeoutMs, false);
    throw e;
  }
}

// A model that hasn't answered after this long gets company: the next model starts at the same time and the first
// good answer wins. A slow free API then costs a few seconds instead of the whole time limit.
const HEDGE_MS = Math.max(5000, Math.round(TOTAL_BUDGET_MS * 0.4));

async function callAI(request, { chain = providerChain(), deadline = Date.now() + TOTAL_BUDGET_MS } = {}) {
  if (process.env.ASSESSMENT_AI_ENABLED === 'false') throw new HttpError('AI generation is switched off for this site.', 503);
  if (!chain[0]?.apiKey) throw new HttpError(`${chain[0]?.keyVar || 'GEMINI_API_KEY'} is not set in Netlify.`, 500);
  const started = Date.now();
  const failures = [];
  const state = { busy: false, truncated: false, authFailed: null, rejected: new Set() };
  const candidates = chain.filter(ps => ps.apiKey).flatMap(ps => ps.models.map(model => ({ ps, model })));

  // One model, with one quick retry when it is rate-limited. Resolves to an answer or null (failure recorded).
  async function tryModel({ ps, model }, signal) {
    let waited = false;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining < 3000 || signal.aborted) return null;
      try {
        const out = await callModel(ps, model, { ...request, signal }, Math.min(remaining, PER_MODEL_TIMEOUT_MS));
        if (out.truncated) { state.truncated = true; failures.push(`${ps.label} ${model}: answer was cut off`); return null; }
        try {
          return { data: parseModelJson(out.text), model: `${ps.label} · ${model}`, ms: Date.now() - started };
        } catch (e) {
          logBadOutput(ps, model, out.text, e);
          failures.push(`${ps.label} ${model}: unreadable answer`);
          return null;
        }
      } catch (e) {
        if (signal.aborted) return null; // another model already answered
        if (!(e instanceof ProviderError)) {
          const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
          failures.push(`${ps.label} ${model}: ${timedOut ? 'timed out' : 'network error'}`);
          return null;
        }
        if (e.kind === 'auth') {
          state.authFailed ??= ps;
          state.rejected.add(ps);
          console.error(`[ai] ${ps.label} rejected the API key (${e.message}). Check ${ps.keyVar}.`);
          failures.push(`${ps.label}: API key rejected`);
          return null;
        }
        if (e.status === 404 || e.status === 410) console.error(`[ai] ${ps.label} model ${model} is not available (${e.message}). Remove it from ${ps.name === 'nvidia' ? 'NVIDIA_MODEL / NVIDIA_FALLBACK_MODELS' : 'GEMINI_MODEL / GEMINI_FALLBACK_MODELS'}.`);
        if (e.kind === 'busy') {
          state.busy = true;
          // Per-minute limits reset quickly: wait briefly and give this model one more chance.
          const wait = Math.min(e.retryAfterMs || RATE_LIMIT_WAIT_MS, RATE_LIMIT_WAIT_MS);
          if (e.status === 429 && !waited && deadline - Date.now() > wait + 8000) { waited = true; await sleep(wait); continue; }
        }
        failures.push(`${ps.label} ${model}: ${e.message}`);
        return null;
      }
    }
  }

  const winner = await new Promise(resolve => {
    let next = 0, running = 0, done = false;
    const controllers = new Set();
    const finish = value => { if (done) return; done = true; for (const c of controllers) c.abort(); resolve(value); };
    const launch = () => {
      if (done) return;
      while (next < candidates.length && state.rejected.has(candidates[next].ps)) next++;
      if (next >= candidates.length || deadline - Date.now() < 3000) { if (!running) finish(null); return; }
      const cand = candidates[next++];
      const ctrl = new AbortController();
      controllers.add(ctrl);
      running++;
      let followed = false; // this attempt has already started the next model
      const hedge = setTimeout(() => { if (!done && !followed) { followed = true; launch(); } }, HEDGE_MS);
      tryModel(cand, ctrl.signal).then(result => {
        clearTimeout(hedge);
        running--;
        controllers.delete(ctrl);
        if (result) return finish(result);
        if (!followed) { followed = true; launch(); }
        else if (!running && next >= candidates.length) finish(null);
        else if (!running) launch();
      });
    };
    launch();
  });
  if (winner) return winner;

  const { busy, truncated, authFailed } = state;
  const detail = failures.join(' | ') || 'no models tried';
  console.error(`[ai] all models failed: ${detail}`);
  if (authFailed && authFailed === chain[0] && !busy) throw new HttpError(`The ${authFailed.label} API key was rejected. Check ${authFailed.keyVar} in Netlify. (${detail})`, 500);
  if (busy) throw new HttpError(`${BUSY_MESSAGE} (${detail})`, 503);
  if (failures.length && failures.every(f => / timed out$/.test(f) || /HTTP 4(04|10)/.test(f)) && failures.some(f => / timed out$/.test(f))) {
    throw new HttpError(`The AI took too long to answer. Try again, or choose a faster model in NVIDIA_MODEL. (${detail})`, 504);
  }
  if (truncated) throw new HttpError(`The AI's answer was too long and got cut off. Ask for fewer questions or a shorter topic. (${detail})`, 502);
  throw new HttpError(`The AI could not complete the request. Try again. (${detail})`, 503);
}

function logBadOutput(ps, model, text, err) {
  const pos = Number(/position (\d+)/.exec(err.message)?.[1]);
  const around = Number.isFinite(pos) ? text.slice(Math.max(0, pos - 200), pos + 200) : text.slice(0, 400);
  console.error(`[ai] ${ps.label} ${model} returned JSON that could not be read: ${err.message}\n--- around the error ---\n${around}`);
}

/* ---------- Reading the model's JSON ---------- */

// Words that, after a backslash, mean a LaTeX command rather than a JSON escape (\frac is not form-feed + "rac").
const LATEX_AFTER_N = /^(?:eq|abla|ot|u|eg|ewline|leq|geq|exists|ormalsize|atural|parallel|left|right)(?![a-zA-Z])/;

// Make the model's text valid JSON without changing what it meant:
// - LaTeX written with single backslashes (\frac, \times, \theta, \,) keeps its backslash,
// - raw line breaks and tabs inside strings become \n and \t,
// - code fences, <think> blocks and any text around the JSON are dropped.
function repairJsonText(text) {
  let s = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1].trim();
  const start = s.search(/[{[]/);
  if (start > 0) s = s.slice(start);
  const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (end >= 0) s = s.slice(0, end + 1);

  let out = '', inString = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inString) { if (ch === '"') inString = true; out += ch; continue; }
    if (ch === '"') { inString = false; out += ch; continue; }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') continue;
    if (ch === '\t') { out += '\\t'; continue; }
    if (ch < ' ') continue;
    if (ch !== '\\') { out += ch; continue; }
    const c = s[i + 1];
    if (c === undefined) { out += '\\\\'; continue; }
    if (c === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { out += s.slice(i, i + 6); i += 5; continue; }
    if (c === '\\' || c === '"' || c === '/') { out += ch + c; i++; continue; }
    const next = s.slice(i + 2, i + 12);
    let latex;
    if ('tbfr'.includes(c)) latex = /^[a-zA-Z]/.test(next);
    else if (c === 'n') latex = LATEX_AFTER_N.test(next);
    else latex = true; // \, \$ \( \alpha ... are never JSON escapes
    out += latex ? '\\\\' + c : ch + c;
    i++;
  }
  return out;
}

function parseModelJson(text) {
  let data;
  try { data = JSON.parse(repairJsonText(text)); }
  catch (e) {
    // Older behaviour as a last resort: parse the text as the model sent it.
    try { data = JSON.parse(String(text).trim()); } catch { throw e; }
  }
  if (Array.isArray(data)) data = { questions: data, results: data };
  if (data && !data.questions && data.test?.questions) data.questions = data.test.questions;
  return data || {};
}

/* ---------- Questions ---------- */

function documentsText(documents, limit) {
  let out = '';
  for (const d of documents || []) {
    if (out.length >= limit) break;
    out += `\n--- ${d.name} ---\n${String(d.text || '').slice(0, limit - out.length)}`;
  }
  return out;
}

// Map loose type names ("Multiple select", "true/false", "short answer", or the whole list) to one real type.
function canonicalType(value) {
  const t = String(value || '').toLowerCase().replace(/[^a-z]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const exact = QUESTION_TYPES.find(q => q.toLowerCase().replace(/[^a-z]/g, ' ').replace(/\s+/g, ' ').trim() === t);
  if (exact) return exact;
  // The model copied the whole list of types: no usable answer.
  if (QUESTION_TYPES.filter(q => t.includes(q.toLowerCase().split(' ')[0])).length > 2) return null;
  if (/multi(ple)? ?(select|answer|response|correct)|select all|mcq multiple|checkbox/.test(t)) return 'MCQ Multiple';
  if (/true|false|t f/.test(t)) return 'True / False';
  if (/mcq|multiple choice|choice|single/.test(t)) return 'MCQ';
  if (/blank|fill|cloze|gap/.test(t)) return 'Fill in the blanks';
  if (/sub ?part|parts|structured|multi ?part/.test(t)) return 'Question with sub-parts';
  if (/long|short|written|essay|extended|open|calculation|explain/.test(t)) return 'Long answer';
  return null;
}

const OPTION_PREFIX = /^\s*(?:\(?[A-Ha-h][.):]|\(?[A-Ha-h]\))\s+/;

// Turn an answer given as an index, a letter ("B"), the option text or a boolean into an option index.
function optionIndex(value, options) {
  if (typeof value === 'boolean') return options.findIndex(o => o.toLowerCase() === String(value));
  if (typeof value === 'number') return Number.isInteger(value) ? value : -1;
  const s = String(value ?? '').trim();
  if (!s) return -1;
  if (/^\d+$/.test(s)) return Number(s);
  if (/^\(?[A-Ha-h][.)]?$/.test(s)) return 'abcdefgh'.indexOf(s.replace(/[().]/g, '').toLowerCase());
  const plain = s.replace(OPTION_PREFIX, '').toLowerCase();
  const byText = options.findIndex(o => o.toLowerCase() === plain);
  if (byText >= 0) return byText;
  if (/^(true|false)$/i.test(plain)) return options.findIndex(o => o.toLowerCase() === plain);
  return -1;
}

// Models sometimes write LaTeX without the $...$ around it ("\pi", "4.5 \times 10^6"), which would show as raw
// text. Wrap such commands (with a number or power right next to them) in $...$, leaving existing maths alone.
const BARE_LATEX = /(?:\d+(?:\.\d*)?\s*)?\\[a-zA-Z]+(?:\[[^\]]*\])?(?:\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\})*(?:\s*\d+(?:\.\d+)?)?(?:\^\{?-?\w+\}?)?/g;
export function fixBareLatex(text) {
  const str = String(text ?? '');
  if (!/\\[a-zA-Z]/.test(str)) return str;
  let out = '', inMath = false, seg = '';
  const flush = () => { out += inMath ? seg : seg.replace(BARE_LATEX, m => `$${m.trim()}$${/\s$/.test(m) ? ' ' : ''}`); seg = ''; };
  for (let k = 0; k < str.length; k++) {
    const c = str[k];
    if (c === '\\' && str[k + 1] === '$') { seg += '\\$'; k++; continue; }
    if (c === '$') { flush(); out += '$'; inMath = !inMath; continue; }
    seg += c;
  }
  if (inMath) { out += seg; return out; } // unbalanced: leave the rest as it is
  flush();
  return out;
}

function normalizeQuestion(q, i, requestedType) {
  q = q && typeof q === 'object' ? q : { text: String(q || '') };
  const asked = QUESTION_TYPES.includes(requestedType) ? requestedType : null;
  let type = asked || canonicalType(q.type) || canonicalType(q.questionType) || 'Long answer';
  let options = (Array.isArray(q.options) ? q.options : q.choices || [])
    .map(o => (o && typeof o === 'object' ? o.text ?? o.label ?? '' : String(o ?? '')).replace(OPTION_PREFIX, '').trim())
    .filter(Boolean);
  if (type === 'True / False' || (!asked && options.length === 2 && options.every(o => /^(true|false)$/i.test(o)))) {
    type = 'True / False';
    options = ['True', 'False'];
  }
  const rawCorrect = q.correct ?? q.correctAnswers ?? q.correct_answer ?? q.answer ?? q.answers ?? [];
  let correct = [...new Set((Array.isArray(rawCorrect) ? rawCorrect : [rawCorrect]).map(v => optionIndex(v, options)))]
    .filter(n => Number.isInteger(n) && n >= 0 && n < options.length)
    .sort((a, b) => a - b);
  // A choice type the model forgot to label: options plus a correct answer.
  if (!asked && !CHOICE_TYPES.includes(type) && options.length >= 2 && correct.length) type = correct.length > 1 ? 'MCQ Multiple' : 'MCQ';
  if (CHOICE_TYPES.includes(type)) {
    if (options.length < 2 || correct.length === 0) type = 'Long answer';
    else if (type === 'MCQ Multiple' && correct.length < 2 && !asked) type = 'MCQ';
    else if (type !== 'MCQ Multiple') correct = correct.slice(0, 1);
  }
  let text = String(q.text ?? q.question ?? q.prompt ?? '').trim();
  // A written question that still came with answer options (e.g. "Which of the following…"): keep them in the text.
  if (!CHOICE_TYPES.includes(type) && options.length >= 2) text += `\n\n${options.map((o, k) => `${String.fromCharCode(65 + k)}. ${o}`).join('\n')}`;
  if (!CHOICE_TYPES.includes(type)) { options = []; correct = []; }
  return {
    id: String(i + 1),
    type,
    text: fixBareLatex(text),
    options: options.map(fixBareLatex),
    correct,
    marks: Math.min(12, Math.max(1, Math.round(Number(q.marks) || (CHOICE_TYPES.includes(type) ? 1 : 4)))),
    explanation: fixBareLatex(String(q.explanation ?? q.markScheme ?? q.mark_scheme ?? '')),
  };
}

/* ---------- Daily limit per student ---------- */

// Counts generated tests per visitor per day (UTC) in Netlify Blobs. The IP address is stored only as a hash.
// Returns a function that records one more test; it is called only after a test was generated.
async function checkDailyLimit(req, context) {
  const none = async () => {};
  const limit = Number(process.env.DAILY_TEST_LIMIT ?? 25);
  if (!Number.isFinite(limit) || limit <= 0) return none;
  const ip = context?.ip || req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for')?.split(',')[0].trim();
  if (!ip) return none;
  const day = new Date().toISOString().slice(0, 10);
  const key = `${day}/${createHash('sha256').update(`${day}:${ip}`).digest('hex').slice(0, 32)}`;
  let store, used;
  try {
    const { getStore } = await import('@netlify/blobs');
    store = getStore('daily-limits');
    used = Number(await store.get(key)) || 0;
  } catch (e) {
    // Blobs is not available (e.g. a plain local run) or failed: never block students because of it.
    console.error(`[limit] daily limit not checked: ${e.message}`);
    return none;
  }
  if (used >= limit) throw new HttpError(`You have made ${limit} tests today, which is the daily limit. It resets at midnight UTC.`, 429);
  return async () => {
    try { await store.set(key, String(used + 1)); } catch (e) { console.error(`[limit] could not record the test: ${e.message}`); }
  };
}

/* ---------- Handlers ---------- */

// The criterion letter the model gave a question, if it is one the student picked. One criterion: always that one.
function questionCriterion(q, criteria) {
  if (criteria.length === 1) return criteria[0].letter;
  const letter = String(q?.criterion ?? '').trim().replace(/^criterion\s*/i, '').slice(0, 1).toUpperCase();
  return criteria.some(c => c.letter === letter) ? letter : '';
}

// The criteria the student picked: [{letter, name, description}], at least one. Accepts the older single-criterion fields.
function selectedCriteria(p) {
  const list = (Array.isArray(p.criteria) ? p.criteria : [])
    .map(c => ({ letter: String(c?.letter || '').trim().toUpperCase().slice(0, 1), name: String(c?.name || ''), description: String(c?.description || '') }))
    .filter(c => /^[A-D]$/.test(c.letter));
  const unique = [...new Map(list.map(c => [c.letter, c])).values()].sort((a, b) => a.letter.localeCompare(b.letter));
  if (unique.length) return unique;
  return [{ letter: String(p.criterion || 'A').trim().slice(0, 1).toUpperCase(), name: String(p.criterionName || ''), description: String(p.criterionDescription || '') }];
}

async function handleGenerate(p) {
  const grade = Math.min(12, Math.max(9, Number(p.grade) || 9));
  const count = Math.min(15, Math.max(1, Number(p.count) || 5));
  const focus = (Array.isArray(p.focus) ? p.focus : []).map(f => String(f || '').trim().slice(0, 200)).filter(Boolean).slice(0, count);
  const parts = Math.min(5, Math.max(1, Math.floor(Number(p.parts)) || 1));
  const part = Math.min(parts - 1, Math.max(0, Math.floor(Number(p.part)) || 0));
  const topic = String(p.prompt || '').trim();
  const isLanguage = LANGUAGE_SUBJECTS.includes(p.subject);
  const criteria = selectedCriteria(p);
  const multi = criteria.length > 1;
  const typeRule = p.qtype === 'Mixed'
    ? `Use a varied mix of question types. Each question's "type" is exactly one of: ${QUESTION_TYPES.map(t => `"${t}"`).join(', ')}.`
    : `Every question must be of type "${p.qtype}".`;

  const system = `You write IB MYP practice assessments for Grade ${grade} students.

Scope: the student's topic is a hard boundary. Every question must directly test something named in the topic. Do not drift into neighbouring topics, the wider unit, or unrelated parts of any source document. If the topic is vague, stay narrow and literal.

Quality: each question is complete, self-contained, specific and different from the others. Write each question the way an IB MYP exam paper does: start with a command term (State, Define, Calculate, Show that, Explain, Describe, Compare, Justify, Evaluate…), give any context or data the student needs, and say exactly what is expected, such as the form of the answer ("in its simplest form", "to 3 significant figures", "in standard form", "with units") and whether to show working. Example: not "Rationalise the denominator: 3/√5." but "Rationalise the denominator of $\\frac{3}{\\sqrt{5}}$. Show your working and give your answer in its simplest form." Sub-parts follow the same rule. Never write placeholders like "Question 1". Match vocabulary, prior knowledge and multi-step reasoning to Grade ${grade} and the requested difficulty. ${multi ? `Target the requested IB criteria: share the questions out as evenly as possible between them, and make each question genuinely assess its own criterion.` : 'Target the requested IB criterion.'}

Format rules:
- Write all maths, formulas, units and chemical notation in LaTeX, always inside $...$, e.g. $20\\,^{\\circ}\\text{C}$. Never write a LaTeX command outside $...$. Write money with an escaped dollar sign, e.g. \\$4500, never a bare $.
- Data tables: write them as Markdown tables, one row per line, e.g. "| Time (s) | Distance (m) |\\n|---|---|\\n| 0 | 0 |". Maths inside a cell goes in $...$. Never use LaTeX tabular or array for tables.
- "type" is exactly one type name from the list, never the whole list.
- MCQ: exactly 4 plausible options, "correct" has exactly one index. Do not put letters like "A." in front of options.
- MCQ Multiple: 4 or 5 options, "correct" has two or more indexes. Say "Select all that apply" in the text.
- True / False: a statement to judge, options ["True","False"], "correct" is [0] or [1].
- Fill in the blanks: show each blank as ____ in the text; the student types the missing words. options and correct are empty.
- Question with sub-parts: start each labelled part (a), (b), (c) on its own new line, each with its marks in brackets like [2].
- Long answer: options and correct are empty.
- marks: 1 to 2 for choice questions, 3 to 12 for written ones, scaled to the work required.
- explanation: a full worked solution written for the student: every step of the working in order, the final answer, and for choice questions why the right answer is right and why each other option is wrong. For written questions also list what earns each mark.
- Correctness comes first. For a choice question, work out the answer before writing the options. The option(s) in "correct" must really be correct and every other option must really be wrong, and the explanation must agree with "correct". Write exact values when exactness matters (e.g. $\\sqrt{2}$, $\\pi$, $0.\\overline{3}$, $0.1010010001\\ldots$), never a rounded or cut-off decimal that changes the answer (3.14159 is rational, $\\pi$ is not).
- criterion: the letter of the criterion the question assesses${multi ? `, one of ${criteria.map(c => c.letter).join(', ')}` : ''}.${isLanguage ? `

Language acquisition: write the questions and any texts in ${p.subjectName || p.subject}, at a level suited to the grade. There is no audio, so for Listening include a short transcript inside the question that stands in for the spoken text. For Speaking, ask the student to write what they would say.` : ''}`;

  const docs = documentsText(p.documents, 40000);
  const user = `Subject: ${p.subjectName || p.subject}
Grade: ${grade}
${multi ? `Criteria (share the questions between them):\n${criteria.map(c => `- ${c.letter}: ${c.name}. ${c.description}`).join('\n')}` : `Criterion ${criteria[0].letter}: ${criteria[0].name}. ${criteria[0].description}`}
Difficulty: ${p.difficulty}
Number of questions: ${count}${focus.length ? `
Write exactly one question for each focus point below, in this order: question 1 tests point 1, question 2 tests point 2, and so on. Each question tests only its own point and nothing else; other questions of this test cover other points. Keep to what each point says: if it says "Definition of X", the question asks for (or about) the definition of X in the requested question type, not a calculation:
${focus.map((f, k) => `${k + 1}. ${f}`).join('\n')}` : parts > 1 ? `
This request is part ${part + 1} of ${parts} of one test; the other parts are written separately at the same time. So that the parts don't repeat each other, split the topic into ${parts} different aspects and write only about aspect ${part + 1}.` : `
No two questions may test the same fact or concept, even in different words.`}
Question type: ${typeRule}
Topic: ${topic || '(none given; use only the source documents)'}
Extra instructions (format and style only, they do not widen the topic): ${p.extra || 'none'}${docs ? `

Source documents. Use only the parts relevant to the topic:${docs}` : ''}`;

  const { data, model, ms } = await callAI({ system, user, schema: QUESTIONS_SCHEMA, shape: QUESTIONS_SHAPE });
  const questions = (Array.isArray(data.questions) ? data.questions : [])
    .slice(0, count)
    .map((q, i) => ({ ...normalizeQuestion(q, i, p.qtype), criterion: questionCriterion(q, criteria) }))
    .filter(q => q.text.length >= 8)
    .map((q, i) => ({ ...q, id: String(i + 1) }));
  if (!questions.length) throw new HttpError('The AI returned no usable questions. Try rewording the topic.', 502);
  return json({ questions, modelUsed: model, ms });
}

// A second pass over the choice questions. The AI judges every option on its own; the site works out the right
// answer from those judgements. If the options have no right answer (or two, for a one-answer question), the AI's
// replacement options are judged again in a second pass, and a question that still doesn't work is removed.
const CHECK_SYSTEM = (p, second) => `You check multiple-choice questions written for IB MYP Grade ${Number(p.grade) || 9} ${p.subjectName || p.subject || ''} students before students see them. Be strict and exact.
For each question:
- working: go through the options one by one and decide, with a short reason, whether each is a correct answer to the question. Judge each option exactly as written: a terminating decimal such as 3.14159 or 1.41421356 is rational even if it looks like pi or root 2; a value with "…" or a repeating bar is what it says.
- optionCorrect: true or false for each option, in order (the same number of values as options). Do not look at which option the writer marked; judge for yourself.
- explanation: for the student. Show the working step by step, then say why the right answer is right and why each other option is wrong. Never mention option numbers, indexes, the writer, or this check.${second ? '' : `
- newOptions and newCorrect: only if no option is correct, or a question that needs exactly one answer (MCQ, True / False) has more than one: rewrite the fewest options needed so that the right number are correct, keep the same number of options in the same order, and give the 0-based indexes of the correct ones in newCorrect. The explanation must then fit the new options. Otherwise leave both empty.`}
Keep LaTeX inside $...$. Return one check per question, using the same id.`;
// The check needs careful reasoning, so it prefers Gemini when its key is set (CHECK_PROVIDER=nvidia to change).
function checkChain() {
  const want = String(process.env.CHECK_PROVIDER || '').trim().toLowerCase();
  const order = want === 'nvidia' ? ['nvidia', 'gemini'] : want === 'gemini' || process.env.GEMINI_API_KEY ? ['gemini', 'nvidia'] : ['nvidia', 'gemini'];
  const chain = order.map(providerSettings).filter(ps => ps.apiKey);
  return chain.length ? chain : providerChain();
}
function fitsType(q, correct) {
  if (q.type === 'MCQ' || q.type === 'True / False') return correct.length === 1;
  return correct.length >= 1; // MCQ Multiple
}
function cleanOptions(q, list) {
  const options = (Array.isArray(list) ? list : []).map(o => fixBareLatex(String(o ?? '').replace(OPTION_PREFIX, '').trim()));
  if (options.length !== q.options.length || options.some(o => !o) || new Set(options.map(o => o.toLowerCase())).size !== options.length) return null;
  if (q.type === 'True / False' && options.join() !== 'True,False') return null;
  return options;
}
const judged = (q, c) => (Array.isArray(c?.optionCorrect) && c.optionCorrect.length === q.options.length
  ? c.optionCorrect.map((v, k) => (v === true || v === 'true' ? k : -1)).filter(k => k >= 0) : null);
const cleanExplanation = (text, fallback) => {
  const t = fixBareLatex(String(text || '').trim());
  return t && !/\b(index|indexes|indices|option \d|the writer|this check)\b/i.test(t) ? t : fallback;
};
async function handleCheck(p) {
  const qs = (Array.isArray(p.questions) ? p.questions : []).slice(0, 15)
    .map(q => ({ id: String(q.id), type: String(q.type || ''), text: String(q.text || '').slice(0, 2000), options: (Array.isArray(q.options) ? q.options : []).map(o => String(o).slice(0, 300)), correct: (Array.isArray(q.correct) ? q.correct : []).map(Number).sort((a, b) => a - b), explanation: String(q.explanation || '').slice(0, 1500) }))
    .filter(q => CHOICE_TYPES.includes(q.type) && q.options.length >= 2 && q.text);
  if (!qs.length) return json({ questions: [], fixed: 0, removed: 0, checked: 0 });
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const ask = async (list, second) => {
    const { data, model } = await callAI({ system: CHECK_SYSTEM(p, second), user: JSON.stringify({ questions: list.map(({ id, type, text, options }) => ({ id, type, text, options })) }), schema: CHECK_SCHEMA, shape: CHECK_SHAPE }, { deadline, chain: checkChain() });
    return { byId: new Map((Array.isArray(data.checks) ? data.checks : []).map(c => [String(c?.id), c])), model };
  };
  const first = await ask(qs, false);
  const out = [], retry = [];
  for (const q of qs) {
    const c = first.byId.get(q.id);
    const t = judged(q, c);
    if (!t) continue; // no usable judgement: leave the question as written
    if (fitsType(q, t)) {
      if (t.join() !== q.correct.join()) out.push({ id: q.id, options: q.options, correct: t, explanation: cleanExplanation(c.explanation, q.explanation) });
      continue;
    }
    // The options don't work. Try the AI's rewrite, judged again from scratch.
    const options = cleanOptions(q, c.newOptions);
    if (options && options.join('\u0000') !== q.options.join('\u0000')) retry.push({ ...q, options, explanation: cleanExplanation(c.explanation, '') });
    else out.push({ id: q.id, remove: true });
  }
  let model = first.model;
  if (retry.length) {
    let second = null;
    try { if (deadline - Date.now() > 6000) second = await ask(retry, true); } catch (e) { console.error(`[check] second pass failed: ${e.message}`); }
    for (const q of retry) {
      const c = second?.byId.get(q.id);
      const t = c ? judged(q, c) : null;
      if (t && fitsType(q, t)) out.push({ id: q.id, options: q.options, correct: t, explanation: cleanExplanation(c.explanation, q.explanation) || q.explanation });
      else out.push({ id: q.id, remove: true });
    }
    if (second) model = second.model;
  }
  return json({ questions: out, fixed: out.filter(o => !o.remove).length, removed: out.filter(o => o.remove).length, checked: qs.length, modelUsed: model });
}

// A list of distinct things to test, one per question, so a test written in parts doesn't repeat itself.
async function handlePlan(p) {
  const grade = Math.min(12, Math.max(9, Number(p.grade) || 9));
  const count = Math.min(15, Math.max(1, Number(p.count) || 5));
  const topic = String(p.prompt || '').trim();
  const criteria = selectedCriteria(p);
  const system = `You plan IB MYP practice tests for Grade ${grade} ${p.subjectName || p.subject || ''}. List every separate thing in the student's topic that one question could test, from the start of the topic to the end, in the order the topic gives them. List at least ${count} and at most 40 items.
Rules: each item is a short, specific phrase (at most 15 words) saying what one question will ask. Follow what the student asked for: if they ask for definitions, every item is "Definition of …" (e.g. "Definition of specific latent heat"); if they ask for calculations, every item is a calculation. Stay strictly inside the topic. No two items may overlap or test the same concept in different words. Cover every unit and section of the topic, not only the first one.${criteria.length > 1 ? ` Share the items between criteria ${criteria.map(c => `${c.letter} (${c.name})`).join(', ')}.` : ''}`;
  const docs = documentsText(p.documents, 20000);
  const user = `Topic: ${topic || '(none given; use only the source documents)'}
Difficulty: ${p.difficulty || 'Mixed'}
Extra instructions: ${p.extra || 'none'}${docs ? `

Source documents:${docs}` : ''}`;
  const { data, model, ms } = await callAI({ system, user, schema: PLAN_SCHEMA, shape: PLAN_SHAPE });
  const seen = new Set();
  const focus = (Array.isArray(data.focus) ? data.focus : Array.isArray(data.questions) ? data.questions : [])
    .map(f => String(typeof f === 'object' ? f?.point ?? f?.focus ?? f?.text ?? '' : f ?? '').trim())
    .filter(f => f && !seen.has(f.toLowerCase()) && seen.add(f.toLowerCase()));
  // Pick items spaced evenly from the start of the list to the end, so the test covers the whole topic.
  const all = focus.splice(0);
  for (let k = 0; k < Math.min(count, all.length); k++) focus.push(all[Math.floor(k * all.length / Math.min(count, all.length))]);
  if (focus.length < Math.ceil(count / 2)) throw new HttpError('The AI could not plan the test.', 502);
  return json({ focus, modelUsed: model, ms });
}

async function handleReview(p) {
  const items = (p.items || []).map(it => ({
    id: String(it.id),
    type: String(it.type || ''),
    criterion: String(it.criterion || ''),
    question: String(it.question || ''),
    marks: Number(it.marks) || 1,
    markScheme: String(it.markScheme || ''),
    studentAnswer: String(it.studentAnswer || '').slice(0, 8000),
    // Pictures in the answer (drawings, graphs), as base64 PNG or JPEG.
    images: (Array.isArray(it.images) ? it.images : []).slice(0, 4)
      .map(im => ({ label: String(im?.label || 'Figure').slice(0, 60), mime: /^image\/(png|jpeg|webp)$/.test(im?.mime) ? im.mime : '', data: String(im?.data || '') }))
      .filter(im => im.mime && im.data.length > 20 && im.data.length < 1_500_000 && /^[A-Za-z0-9+/=]+$/.test(im.data)),
  }));
  if (!items.length) return json({ results: [] });

  const c = p.config || {};
  const crits = selectedCriteria(c);
  const critText = crits.length > 1
    ? `criteria ${crits.map(x => `${x.letter} (${x.name})`).join(', ')}. Each item's "criterion" says which one it assesses; mark it against that criterion`
    : `criterion ${crits[0].letter} (${crits[0].name})`;
  const system = `You mark IB MYP practice answers for Grade ${Number(c.grade) || 9} ${c.subjectName || c.subject || ''}, ${critText}.
For each item, award a score from 0 to its marks, using the mark scheme as guidance. Give credit for valid alternative methods. Judge only what the student actually wrote. An empty answer scores 0 with result "Not answered".
feedback: one to three sentences on what was right and wrong. improvement: one concrete next step. Write maths in LaTeX inside $...$ and money as \\$5.
Rows written as "| a | b |" are a table the student made.`;
  const seeNote = `
Answers may contain "[Figure 1: drawing]" or "[Figure 2: graph of y = …]". The pictures of those figures are attached after the items, each labelled with its item id and figure number. Look at each picture carefully and mark it as part of the answer: a labelled diagram, sketch, graph, table or working the student drew counts exactly like written work. Describe in the feedback what the figure shows and what is right or missing in it.
Return one result per item, using the same id.`;
  const blindNote = `
Answers may contain "[Figure 1: drawing]", a diagram the student drew that you cannot see: mark the rest of the answer, do not take marks off for the drawing, and say in the feedback that the drawing could not be checked. "[Figure 2: graph of y = …]" is a graph the student plotted of those functions.
Return one result per item, using the same id.`;
  const docs = documentsText(p.documents, 20000);
  const user = JSON.stringify({ items: items.map(({ images, ...it }) => it) }) + (docs ? `\n\nSource documents the questions were based on:${docs}` : '');
  const images = items.flatMap(it => it.images.map(im => ({ ...im, label: `Item ${it.id}, ${im.label}:` })));

  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let answer = null;
  const seeing = images.length ? visionChain() : [];
  if (seeing.length) {
    // Mark with a model that can see the figures; if none can right now, mark the words alone.
    try {
      answer = await callAI({ system: system + seeNote, user, images, schema: REVIEW_SCHEMA, shape: REVIEW_SHAPE }, { chain: seeing, deadline: Date.now() + Math.round(TOTAL_BUDGET_MS * 0.65) });
      answer.sawFigures = true;
    } catch (e) {
      console.error(`[review] could not mark the figures with a picture model: ${e.message}`);
    }
  }
  answer ||= await callAI({ system: system + blindNote, user, schema: REVIEW_SCHEMA, shape: REVIEW_SHAPE }, { deadline });
  const { data, model, ms } = answer;
  const RESULTS = ['Correct', 'Partially correct', 'Needs improvement', 'Not answered'];
  const byId = new Map((Array.isArray(data.results) ? data.results : []).map(r => [String(r?.id), r]));
  const results = items.map((it, idx) => {
    const r = byId.get(it.id) || (Array.isArray(data.results) && data.results.length === items.length ? data.results[idx] : null);
    if (!r) return { id: it.id, score: 0, result: 'Needs improvement', feedback: 'The reviewer skipped this answer. Run the review again.', improvement: '' };
    const score = Math.min(it.marks, Math.max(0, Math.round(Number(r.score) * 2) / 2 || 0));
    return {
      id: it.id,
      score,
      result: RESULTS.includes(r.result) ? r.result : score >= it.marks ? 'Correct' : score > 0 ? 'Partially correct' : 'Needs improvement',
      feedback: String(r.feedback || ''),
      improvement: String(r.improvement || ''),
    };
  });
  return json({ results, modelUsed: model, ms, figuresChecked: images.length ? !!answer.sawFigures : undefined });
}

let accountRoute = null;
export default async function handler(req, context) {
  accountRoute ||= accountRoutes({ callAI, json });
  const route = new URL(req.url).pathname.replace(/^\/(\.netlify\/functions\/api|api)/, '');
  try {
    if (req.method !== 'POST') return json({ error: 'Not found' }, 404);
    let body;
    try { body = await req.json(); } catch { return json({ error: 'Request body was not valid JSON.' }, 400); }
    if (route === '/generate') {
      // A test counts once: retries of a test that timed out (written again in parts) are not counted.
      const recordTest = body.retry || Number(body.part) > 0 ? async () => {} : await checkDailyLimit(req, context);
      const res = await handleGenerate(body);
      await recordTest();
      return res;
    }
    if (route === '/review') return await handleReview(body);
    if (route === '/plan') return await handlePlan(body);
    if (route === '/check') return await handleCheck(body);
    const acct = await accountRoute(route, req, body);
    if (acct) return acct;
    return json({ error: 'Not found' }, 404);
  } catch (e) {
    return json({ error: e.message || String(e) }, e.status || 500);
  }
}

// Exposed for the tests in tests/.
export const _test = { fixBareLatex, repairJsonText, parseModelJson, normalizeQuestion, canonicalType, optionIndex, providerChain, visionChain };
