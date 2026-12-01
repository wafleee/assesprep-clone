import crypto from 'node:crypto';
import { getStore } from '@netlify/blobs';

function parseModelList(value) {
  return String(value || '')
    .split(',')
    .map(x => x.trim())
    .filter(Boolean);
}

// Provider + model selection is controlled only by Netlify Environment Variables.
//   AI_PROVIDER            = 'gemini' (default) or 'nvidia'
//   <PROVIDER>_MODEL       = primary model, e.g. GEMINI_MODEL or NVIDIA_MODEL
//   <PROVIDER>_FALLBACK_MODELS = comma-separated fallback models, in order
// NVIDIA NIM is OpenAI-compatible (https://integrate.api.nvidia.com/v1).
const GEMINI_ENDPOINT = process.env.GEMINI_API_ENDPOINT || 'https://generativelanguage.googleapis.com/v1beta';
const NVIDIA_ENDPOINT = process.env.NVIDIA_API_ENDPOINT || 'https://integrate.api.nvidia.com/v1';

function providerSettings(name) {
  if (name === 'nvidia') {
    return {
      name: 'nvidia',
      style: 'openai',
      label: 'NVIDIA NIM',
      apiKey: process.env.NVIDIA_API_KEY || '',
      endpoint: NVIDIA_ENDPOINT,
      model: String(process.env.NVIDIA_MODEL || '').trim(),
      fallbackModels: parseModelList(process.env.NVIDIA_FALLBACK_MODELS),
    };
  }
  return {
    name: 'gemini',
    style: 'gemini',
    label: 'Google Gemini',
    apiKey: process.env.GEMINI_API_KEY || '',
    endpoint: GEMINI_ENDPOINT,
    model: String(process.env.GEMINI_MODEL || '').trim(),
    fallbackModels: parseModelList(process.env.GEMINI_FALLBACK_MODELS),
  };
}
function activeProviderName() {
  const p = String(process.env.AI_PROVIDER || 'gemini').trim().toLowerCase();
  return p === 'nvidia' ? 'nvidia' : 'gemini';
}
function modelChain(ps) {
  return [...new Set([ps.model, ...ps.fallbackModels].filter(Boolean))];
}
// Primary provider first, then the other provider as an automatic backup when it has a key.
function providerChain() {
  const primary = activeProviderName();
  const order = primary === 'nvidia' ? ['nvidia', 'gemini'] : ['gemini', 'nvidia'];
  return order.map(providerSettings).filter(ps => ps.apiKey && modelChain(ps).length);
}
const STORE = getStore({ name: 'assessment-studio-config', consistency: 'strong' });
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const jsonHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: jsonHeaders });
}

function timingSafeEqualStrings(a, b) {
  const ah = crypto.createHash('sha256').update(String(a)).digest();
  const bh = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ah, bh);
}

function signToken(exp) {
  const secret = process.env.ADMIN_PASSWORD || '';
  return crypto.createHmac('sha256', secret).update(`assessment-admin:${exp}`).digest('base64url');
}

function issueToken() {
  const exp = Date.now() + TOKEN_TTL_MS;
  return `${exp}.${signToken(exp)}`;
}

function validToken(req) {
  const auth = req.headers.get('authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  const token = auth.slice(7);
  const dot = token.indexOf('.');
  if (dot <= 0) return false;
  const exp = Number(token.slice(0, dot));
  const sig = token.slice(dot + 1);
  if (!Number.isFinite(exp) || Date.now() > exp || !sig) return false;
  return timingSafeEqualStrings(sig, signToken(exp));
}

async function readStoredConfig() {
  try {
    const saved = await STORE.get('global-config', { type: 'json', consistency: 'strong' });
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

async function getConfig() {
  const saved = await readStoredConfig();
  const active = providerSettings(activeProviderName());
  const backups = providerChain().filter(p => p.name !== active.name).map(p => p.label);
  return {
    enabled: saved.enabled !== undefined ? !!saved.enabled : process.env.ASSESSMENT_AI_ENABLED !== 'false',
    // Top-level fields describe the ACTIVE provider (used by /config and the admin panel).
    provider: active.name,
    providerLabel: active.label,
    endpoint: active.endpoint,
    model: active.model,
    fallbackModels: active.fallbackModels,
    apiKey: active.apiKey,
    backupProviders: backups, // other providers that will be tried automatically if the active one fails
  };
}

async function parseBody(req) {
  const text = await req.text();
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { throw new Error('Request body was not valid JSON.'); }
}

function stripCodeFence(s) {
  return String(s).replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

// LaTeX commands whose first letter is also a valid JSON escape (\b \f \n \r \t).
// When Gemini writes "\frac" instead of "\\frac", JSON.parse does NOT fail: it silently
// turns "\f" into an invisible form-feed character and the student sees "rac{F}{A}".
// These words are therefore treated as LaTeX, not as JSON escapes.
const LATEX_ESCAPE_WORDS = new Set([
  // \b...
  'b', 'beta', 'bar', 'begin', 'bf', 'binom', 'big', 'bigl', 'bigr', 'bigg', 'biggl', 'biggr', 'bmod', 'bot',
  'boxed', 'because', 'bullet', 'backslash', 'blacktriangle', 'bigcup', 'bigcap', 'breve', 'bmatrix', 'bf', 'bold', 'boldsymbol',
  // \f...
  'frac', 'forall', 'flat', 'frown', 'footnotesize', 'fbox',
  // \n...
  'neq', 'nabla', 'neg', 'nu', 'not', 'notin', 'newline', 'nleq', 'ngeq', 'nless', 'ngtr', 'nmid',
  'nparallel', 'nsubseteq', 'nexists', 'nearrow', 'nwarrow', 'natural', 'normalsize',
  // \r...
  'rho', 'right', 'rightarrow', 'rightleftharpoons', 'rightharpoonup', 'rightharpoondown', 'rangle',
  'rceil', 'rfloor', 'rm', 'rbrace', 'rvert', 'rVert', 'ref', 'rbrack',
  // \t...
  'times', 'theta', 'text', 'textbf', 'textit', 'textrm', 'textsf', 'texttt', 'textup', 'textdegree',
  'textnormal', 'tau', 'tan', 'tanh', 'to', 'top', 'triangle', 'triangleq', 'therefore', 'tilde', 'tfrac',
  'tt', 'tiny', 'thinspace', 'textcelsius',
]);

function repairJsonText(text) {
  // Walks the JSON text and fixes problems that only occur inside string values:
  //  - LaTeX backslashes that are invalid JSON escapes (\sqrt, \pi, \( ...)
  //  - LaTeX commands that look like valid escapes (\frac, \times, \theta, \neq ...)
  //  - raw line breaks / tabs inside strings (common when the AI writes tables)
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (!inString) {
      if (ch === '"') inString = true;
      out += ch;
      continue;
    }
    if (ch === '"') { inString = false; out += ch; continue; }
    if (ch === '\n') { out += '\\n'; continue; }
    if (ch === '\r') { out += '\\r'; continue; }
    if (ch === '\t') { out += '\\t'; continue; }
    if (ch < ' ') { continue; }
    if (ch === '\\') {
      const next = text[i + 1];
      if (next && '"\\/'.includes(next)) {
        out += ch + next;
        i++;
      } else if (next && 'bfnrt'.includes(next)) {
        const word = /^[A-Za-z]+/.exec(text.slice(i + 1))?.[0] || next;
        if (LATEX_ESCAPE_WORDS.has(word)) {
          out += '\\\\'; // keep the backslash literally: \frac stays \frac
        } else {
          out += ch + next; // a real escape such as \n before normal text
          i++;
        }
      } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) {
        out += text.slice(i, i + 6);
        i += 5;
      } else {
        out += '\\\\';
      }
      continue;
    }
    out += ch;
  }
  return out;
}

function parseJsonObject(s, label = 'AI') {
  const clean = stripCodeFence(s);
  const candidates = [clean];
  const objStart = clean.indexOf('{');
  const objEnd = clean.lastIndexOf('}');
  if (objStart >= 0 && objEnd > objStart && (objStart !== 0 || objEnd !== clean.length - 1)) candidates.push(clean.slice(objStart, objEnd + 1));
  let lastError = null;
  for (const candidate of candidates) {
    // Repair FIRST. Parsing the raw text first can "succeed" while silently corrupting LaTeX.
    try { return JSON.parse(repairJsonText(candidate)); } catch (e) { lastError = e; }
    try { return JSON.parse(candidate); } catch {}
  }
  // Diagnostics for Netlify Function logs (AI output only; never secrets).
  const pos = Number(/position (\d+)/.exec(lastError?.message || '')?.[1]);
  const around = Number.isFinite(pos) ? clean.slice(Math.max(0, pos - 150), pos + 150) : clean.slice(0, 300);
  console.error(`[${label}] JSON parse failed: ${lastError?.message}. Length ${clean.length}. Near error: ${JSON.stringify(around)}`);
  throw new Error('AI response was not valid JSON. Please try again; if this repeats, try fewer questions or simpler formatting.');
}

function extractQuestions(parsed) {
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed?.questions)) return parsed.questions;
  if (Array.isArray(parsed?.test?.questions)) return parsed.test.questions;
  return null;
}

class GeminiTemporaryError extends Error {
  constructor(message, status = 503) {
    super(message);
    this.name = 'GeminiTemporaryError';
    this.status = status;
  }
}

function retryDelayMs(response, attempt) {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(8000, Math.max(500, seconds * 1000));
    const date = Date.parse(retryAfter);
    if (Number.isFinite(date)) return Math.min(8000, Math.max(500, date - Date.now()));
  }
  return Math.min(8000, 1500 * (2 ** attempt));
}

async function callGemini(messages, ps) {
  const config = ps; // ps carries apiKey + endpoint for this provider
  const contents = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    contents.push({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(m.content || '') }],
    });
  }
  const systemInstruction = messages.find(m => m.role === 'system')?.content || '';
  const requestBody = { contents };
  if (systemInstruction) requestBody.systemInstruction = { parts: [{ text: String(systemInstruction) }] };
  // JSON mode: Gemini escapes backslashes and line breaks correctly in this mode.
  // If a configured model rejects it (HTTP 400), the request is retried once without it.
  requestBody.generationConfig = { responseMimeType: 'application/json' };
  let jsonModeDropped = false;

  const models = modelChain(ps);
  if (models.length === 0) {
    throw new Error('No Gemini models are configured. Set GEMINI_MODEL in Netlify Environment Variables.');
  }
  let saw429 = false;
  let saw503 = false;
  const failures = [];
  const deadline = Date.now() + 48000; // stay below Netlify's synchronous function timeout

  for (let modelIndex = 0; modelIndex < models.length; modelIndex++) {
    const model = models[modelIndex];
    const endpoint = `${config.endpoint.replace(/\/$/, '')}/models/${encodeURIComponent(model)}:generateContent`;

    // Retry the first failure once, but keep the total request bounded so a chain of
    // unavailable models cannot turn into a Netlify gateway timeout/HTML response.
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (Date.now() >= deadline) break;
      const remaining = Math.max(1000, Math.min(15000, deadline - Date.now()));
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), remaining);
      let r;
      try {
        r = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': config.apiKey,
          },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
      } catch (err) {
        if (attempt === 0 && Date.now() + 1800 < deadline) {
          await new Promise(resolve => setTimeout(resolve, 1200));
          continue;
        }
        break;
      } finally {
        clearTimeout(timeout);
      }

      const txt = await r.text();
      if (r.ok) {
        let data;
        try { data = JSON.parse(txt); } catch { throw new Error(`Gemini returned an invalid response from ${model}.`); }
        const candidate = data?.candidates?.[0];
        const content = candidate?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('') || '';
        if (candidate?.finishReason === 'MAX_TOKENS') {
          throw new Error(`The AI's answer was cut off before it finished (${model} hit its output limit). Try fewer questions or a shorter document.`);
        }
        if (!content) {
          throw new Error(data?.promptFeedback?.blockReason
            ? `Gemini blocked the request: ${data.promptFeedback.blockReason}`
            : `Gemini returned no text from ${model}.`);
        }
        return { content, model };
      }

      if (r.status === 429 || r.status === 503) {
        failures.push(`${model}: HTTP ${r.status}`);
        if (r.status === 429) saw429 = true;
        if (r.status === 503) saw503 = true;
        if (attempt === 0 && Date.now() + 2200 < deadline) {
          await new Promise(resolve => setTimeout(resolve, retryDelayMs(r, attempt)));
          continue;
        }
        break; // move to the next model immediately
      }

      // Model not found/not enabled: skip it and try the next fallback.
      if (r.status === 404) { failures.push(`${model}: HTTP 404 (model unavailable or not enabled)`); break; }
      if (r.status === 400) {
        let detail = '';
        try { detail = JSON.parse(txt)?.error?.message || ''; } catch {}
        if (!jsonModeDropped && /mime|generation_?config|response_?schema/i.test(detail)) {
          // This model does not accept JSON mode: retry it once in plain-text mode.
          delete requestBody.generationConfig;
          jsonModeDropped = true;
          attempt--;
          continue;
        }
        failures.push(`${model}: HTTP 400${detail ? ` — ${detail}` : ''}`);
        break;
      }
      if (r.status === 401 || r.status === 403) throw new Error('The Gemini API key is invalid or does not have access to the selected model. Ask the administrator to check the API configuration.');
      failures.push(`${model}: HTTP ${r.status}`);
      break;
    }
  }

  const detail = failures.length ? ` Details: ${failures.join(' | ')}` : '';
  if (saw429 && !saw503) {
    throw new GeminiTemporaryError(`Gemini rate limits were returned by the configured models. Tried: ${models.join(', ')}.${detail}`, 429);
  }
  if (saw503) {
    throw new GeminiTemporaryError(`Gemini temporarily rejected the configured models. Tried: ${models.join(', ')}.${detail}`, 503);
  }
  throw new GeminiTemporaryError(`None of the configured Gemini models could handle this request. Tried: ${models.join(', ')}.${detail}`, 503);
}

// NVIDIA NIM (and any OpenAI-compatible endpoint): POST {endpoint}/chat/completions
async function callOpenAICompatible(messages, ps) {
  const models = modelChain(ps);
  if (models.length === 0) throw new Error(`No ${ps.label} models are configured. Set ${ps.name.toUpperCase()}_MODEL in Netlify Environment Variables.`);
  const base = ps.endpoint.replace(/\/$/, '');
  const url = `${base}/chat/completions`;
  const chatMessages = messages.map(m => ({ role: m.role, content: String(m.content || '') }));

  let saw429 = false, saw503 = false, jsonModeDropped = false;
  const failures = [];
  const deadline = Date.now() + 48000;

  for (const model of models) {
    const requestBody = { model, messages: chatMessages, temperature: 0.6, max_tokens: 8192 };
    if (!jsonModeDropped) requestBody.response_format = { type: 'json_object' };
    const maxAttempts = 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (Date.now() >= deadline) break;
      const remaining = Math.max(1000, Math.min(20000, deadline - Date.now()));
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), remaining);
      let r;
      try {
        r = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${ps.apiKey}` },
          body: JSON.stringify(requestBody),
          signal: controller.signal,
        });
      } catch {
        if (attempt === 0 && Date.now() + 1800 < deadline) { await new Promise(res => setTimeout(res, 1200)); continue; }
        break;
      } finally { clearTimeout(timeout); }

      const txt = await r.text();
      if (r.ok) {
        let data;
        try { data = JSON.parse(txt); } catch { throw new Error(`${ps.label} returned an invalid response from ${model}.`); }
        const choice = data?.choices?.[0];
        const content = typeof choice?.message?.content === 'string'
          ? choice.message.content
          : (Array.isArray(choice?.message?.content) ? choice.message.content.map(c => c?.text || '').join('') : '');
        if (choice?.finish_reason === 'length') {
          throw new Error(`The AI's answer was cut off before it finished (${model} hit its output limit). Try fewer questions or a shorter document.`);
        }
        if (!content.trim()) throw new Error(`${ps.label} returned no text from ${model}.`);
        return { content, model, provider: ps.name };
      }

      let detail = '';
      try { detail = JSON.parse(txt)?.error?.message || JSON.parse(txt)?.detail || ''; } catch { detail = txt.slice(0, 160); }

      if (r.status === 429 || r.status === 503 || r.status >= 500) {
        failures.push(`${model}: HTTP ${r.status}`);
        if (r.status === 429) saw429 = true; else saw503 = true;
        if (attempt === 0 && Date.now() + 2200 < deadline) { await new Promise(res => setTimeout(res, retryDelayMs(r, attempt))); continue; }
        break;
      }
      if (r.status === 404) { failures.push(`${model}: HTTP 404 (model unavailable)`); break; }
      if (r.status === 400) {
        if (!jsonModeDropped && /response_format|json|schema/i.test(detail)) {
          delete requestBody.response_format; jsonModeDropped = true; attempt--; continue;
        }
        failures.push(`${model}: HTTP 400${detail ? ` — ${detail}` : ''}`); break;
      }
      if (r.status === 401 || r.status === 403) throw new Error(`The ${ps.label} API key is invalid or has no access to ${model}. Ask the administrator to check NVIDIA_API_KEY in Netlify. ${detail}`.trim());
      failures.push(`${model}: HTTP ${r.status}${detail ? ` — ${detail}` : ''}`); break;
    }
  }
  const detail = failures.length ? ` Details: ${failures.join(' | ')}` : '';
  throw new GeminiTemporaryError(`None of the configured ${ps.label} models could handle this request. Tried: ${models.join(', ')}.${detail}`, saw429 && !saw503 ? 429 : 503);
}

// Dispatcher: try the active provider, then fall back to any other configured provider.
async function callAI(messages, config) {
  if (!config.enabled) throw new Error('Global AI generation is disabled in the admin panel.');
  const providers = providerChain();
  if (providers.length === 0) throw new Error('No AI provider is configured. Set GEMINI_API_KEY or NVIDIA_API_KEY (plus the matching _MODEL) in Netlify.');
  const problems = [];
  for (let i = 0; i < providers.length; i++) {
    const ps = providers[i];
    try {
      return ps.style === 'gemini' ? await callGemini(messages, ps) : await callOpenAICompatible(messages, ps);
    } catch (e) {
      // Only roll over to a backup provider on temporary/capacity errors, not on bad input or a blocked prompt.
      const temporary = e instanceof GeminiTemporaryError;
      problems.push(`${ps.label}: ${e.message}`);
      if (!temporary || i === providers.length - 1) {
        if (problems.length > 1) { const err = new Error(problems.join(' || ')); err.status = e?.status || 503; throw err; }
        throw e;
      }
    }
  }
}

async function handleGenerate(req) {
  const p = await parseBody(req);
  const config = await getConfig();
  const docs = (p.documents || []).map(d => `\nDOCUMENT ${d.name}:\n${String(d.text || '').slice(0, 50000)}`).join('');
  const grade = Math.min(12, Math.max(9, Number(p.grade) || 9));
  const topic = String(p.prompt || '').trim();
  const system = `You are an expert IB MYP assessment author. The student's TOPIC / REQUEST is a HARD SCOPE BOUNDARY, not a suggestion. Generate genuinely NEW, specific questions that stay directly and narrowly within that topic. Never broaden the topic into the rest of the subject, chapter, unit, criterion, or document unless the student explicitly asks for that broader material. Never use placeholders such as "Question 1", "Question 2", "a question about...", or generic instructions. Each item must be a complete question that could be given to a student immediately.

TOPIC LOCK RULES (CRITICAL):
1. Treat the exact TOPIC / REQUEST supplied by the user as the only content scope for the questions.
2. Before writing questions, silently identify the concrete concepts, terms, processes, examples, and constraints explicitly present in the topic. Use those as the topic anchors.
3. Every question must directly test at least one of those anchors and must not rely on an unrelated concept.
4. Do NOT turn a narrow topic into a general subject test. Do NOT add adjacent or commonly related topics unless the user explicitly included them.
5. If the topic contains multiple concepts joined by words such as "and", cover those requested concepts; do not replace them with a broader unit.
6. If the topic is vague, stay literal and make the questions narrower around the words the user actually supplied rather than guessing a larger curriculum topic.
7. SOURCE DOCUMENTS are reference material only. Use only the portions relevant to the requested topic. A document does NOT authorize questions on unrelated material.
8. ADDITIONAL INSTRUCTIONS may change question format or style, but must not expand the content scope unless the user explicitly says so.
9. Silently perform a final topic-scope check on every question before returning it. Remove or rewrite any question that could reasonably be described as mainly testing a different topic.

Base the content tightly on the requested SUBJECT, TOPIC, GRADE, CRITERION and difficulty, with the TOPIC taking priority for content scope.

GRADE CALIBRATION IS CRITICAL: Every question must be appropriate for Grade ${grade}. Match expected prior knowledge, vocabulary, reading level, mathematical/scientific complexity, abstraction, multi-step reasoning, and scaffolding to Grade ${grade}. Grade 9 should use age-appropriate concepts and a lower level of prerequisite knowledge than Grades 10–12; Grade 12 may require the most advanced reasoning and synthesis of the four levels. Do not introduce concepts normally beyond the selected grade unless the student's topic explicitly requires them. Within the selected grade, still follow the requested difficulty setting.

Return ONLY valid JSON in this exact shape. Ensure every backslash inside a JSON string is correctly JSON-escaped; never emit a raw LaTeX backslash that makes the JSON invalid. For tables, put a Markdown table directly in the question text using pipe-separated columns and a separator row (each table row on its own line, separated by \\n); never use LaTeX \\begin{tabular} or \\begin{array} for tables. Write all mathematics inside $...$ delimiters. The "type" field must be exactly ONE of the listed type names, never the whole list. For QUESTION TYPE Mixed, distribute the requested count across at least three suitable types from Long answer, MCQ, MCQ Multiple, True / False, Fill in the blanks, and Question with sub-parts; set each question type to its actual type. Exact response shape: {"questions":[{"id":"1","type":"Long answer|MCQ|MCQ Multiple|True / False|Fill in the blanks|Question with sub-parts","text":"complete student-facing question","options":["option 1","option 2","option 3","option 4"],"answer":0,"marks":6,"criterion":"${p.criterion}","criterionName":"${p.criterionName}","explanation":"brief reasoning for the correct answer or marking focus"}]}

Requirements: ${p.qtype === 'Mixed' ? 'Use a genuine mix of question types across the set, with each question type field set to the actual type; include MCQ only if permitted.' : 'Follow the selected question type exactly.'} ${p.allowMCQ ? 'MCQs are permitted when appropriate.' : 'Do not use MCQs.'} For MCQ provide exactly 4 plausible options and one correct answer. For MCQ Multiple provide 4 or 5 plausible options and an array of correct option indices. For True / False provide two options or omit options and use answer 0/1. For long-answer or sub-part questions, do not include a student answer, but include an explanation describing the expected reasoning. Avoid repeating scenarios or wording. Make every question materially different.

TOPIC SCOPE REMINDER: The generated questions must stay inside this exact user request: ${topic || '(no topic supplied; use the smallest reasonable scope from the other fields, but do not create a broad subject test)'}`;
  const user = `SUBJECT: ${p.subject}
GRADE: ${grade}
IB CRITERION: ${p.criterion} — ${p.criterionName}
CRITERION DESCRIPTION: ${p.criterionDescription || ''}
QUESTION TYPE: ${p.qtype}
DIFFICULTY: ${p.difficulty}
NUMBER OF QUESTIONS: ${p.count}
TOPIC / REQUEST (HARD CONTENT SCOPE): ${topic || '(none supplied)'}
ADDITIONAL INSTRUCTIONS: ${p.extra || 'None'}
SOURCE DOCUMENTS (USE ONLY RELEVANT SECTIONS):${docs || ' None'}

FINAL INSTRUCTION: Do not generate questions merely because they are related to the subject, criterion, or source document. Every question must be directly answerable from and focused on the specific topic/request above.`;
  const result = await callAI([{ role: 'system', content: system }, { role: 'user', content: user }], config);
  const parsed = parseJsonObject(result.content, 'generate');
  const questions = extractQuestions(parsed);
  if (!questions || questions.length === 0) throw new Error('AI returned no questions.');
  return json({ questions: questions.slice(0, Math.max(1, Number(p.count) || 5)), modelUsed: result.model });
}

async function handleReview(req) {
  const p = await parseBody(req);
  const config = await getConfig();
  const system = `You are an objective IB MYP assessment reviewer. Review each student's response against the exact generated question and criterion. Return ONLY valid JSON: {"results":[{"score":0,"feedback":"specific feedback","result":"Correct|Partially correct|Needs improvement|Not answered","improvement":"specific next step"}]}. Award an integer or sensible decimal score from 0 to that question's marks. For MCQs use the stored answer key. For written responses, judge the actual content, reasoning, evidence, calculations and criterion alignment. Do not invent what the student wrote.`;
  const result = await callAI([{ role: 'system', content: system }, { role: 'user', content: JSON.stringify({ config: p.config, questions: p.questions, answers: p.answers, documents: p.documents }) }], config);
  const parsed = parseJsonObject(result.content, 'review');
  const results = Array.isArray(parsed) ? parsed : parsed?.results;
  if (!Array.isArray(results)) throw new Error('AI reviewer returned no results.');
  return json({ results, modelUsed: result.model });
}

export default async function handler(req) {
  try {
    const url = new URL(req.url);
    let route = url.pathname;
    const functionPrefix = '/.netlify/functions/api';
    if (route === functionPrefix) route = '/';
    else if (route.startsWith(functionPrefix + '/')) route = route.slice(functionPrefix.length);
    else if (route.startsWith('/api/')) route = route.slice(4);

    if (req.method === 'GET' && route === '/config') {
      const c = await getConfig();
      return json({ configured: !!c.apiKey, enabled: !!c.enabled, provider: c.provider, providerLabel: c.providerLabel, backupProviders: c.backupProviders, model: c.model, fallbackModels: c.fallbackModels, config: !!c.apiKey && !!c.enabled });
    }

    if (req.method === 'POST' && route === '/admin/login') {
      if (!process.env.ADMIN_PASSWORD) return json({ error: 'Admin login is not configured. Set ADMIN_PASSWORD in Netlify Environment Variables.' }, 503);
      const b = await parseBody(req);
      if (!timingSafeEqualStrings(String(b.password || ''), process.env.ADMIN_PASSWORD)) return json({ error: 'Invalid admin password' }, 401);
      const c = await getConfig();
      return json({ token: issueToken(), config: { provider: c.provider, providerLabel: c.providerLabel, backupProviders: c.backupProviders, model: c.model, fallbackModels: c.fallbackModels, endpoint: c.endpoint, enabled: c.enabled, hasKey: !!c.apiKey } });
    }

    if (req.method === 'POST' && route === '/admin/logout') return json({ ok: true });

    if (req.method === 'GET' && route === '/admin/config') {
      if (!validToken(req)) return json({ error: 'Unauthorized' }, 401);
      const c = await getConfig();
      return json({ provider: c.provider, providerLabel: c.providerLabel, backupProviders: c.backupProviders, model: c.model, fallbackModels: c.fallbackModels, endpoint: c.endpoint, enabled: c.enabled, hasKey: !!c.apiKey });
    }

    if (req.method === 'POST' && route === '/admin/config') {
      if (!validToken(req)) return json({ error: 'Unauthorized' }, 401);
      const b = await parseBody(req);
      const enabled = b.enabled !== false;
      // Model selection is environment-variable-only; this endpoint only stores the global enabled flag.
      await STORE.setJSON('global-config', { enabled });
      const c = await getConfig();
      return json({ provider: c.provider, providerLabel: c.providerLabel, backupProviders: c.backupProviders, model: c.model, fallbackModels: c.fallbackModels, endpoint: c.endpoint, enabled: c.enabled, hasKey: !!c.apiKey });
    }

    if (req.method === 'POST' && route === '/generate') return await handleGenerate(req);
    if (req.method === 'POST' && route === '/review') return await handleReview(req);

    return json({ error: 'Not found' }, 404);
  } catch (e) {
    const status = Number(e?.status) || 500;
    return json({ error: e?.message || String(e) }, status);
  }
}

