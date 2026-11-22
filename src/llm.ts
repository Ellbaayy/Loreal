// LORE-AI LLM layer.
// Chat / vision run through a provider chain: Kenari -> Groq -> Hugging Face.
// Audio transcription runs through Groq Whisper -> Hugging Face Whisper.

// ── Kenari (primary) ──
// OpenAI-compatible gateway. https://kenari.id/v1
const KENARI_API_KEY = process.env.KENARI_API_KEY || '';
const KENARI_BASE_URL = process.env.KENARI_BASE_URL || 'https://kenari.id/v1';
// Measured 2026-11-21 on the real 50-perfume prompt, six runs each:
//   deepseek-v4-flash        7.7 s median, valid JSON, 3 in-catalogue ids
//   deepseek-v4-1-flash low    34.5 s median, up to 53 s (writes ~5 k chars of
//                              reasoning_content before the answer)
//   deepseek-v4-1-flash none   22.2 s median, up to 45 s
// The user-facing budget is a few seconds, so the non-reasoning model is the
// default; set LORE_MODEL to a reasoning model if answer quality matters more
// than latency, and keep LORE_TIMEOUT_MS above its worst case.
const LORE_MODEL = process.env.LORE_MODEL || 'deepseek-v4-flash';
// Kenari exposes reasoning_options low/high/max. Sent as reasoning_effort and
// retried without if the gateway rejects the field. 'none' disables it.
const LORE_REASONING_EFFORT = process.env.LORE_REASONING_EFFORT || '';
// The model must stop by itself; without a cap a reasoning model can spend the
// whole budget thinking. 3 k tokens fits three recommendations comfortably.
const LORE_MAX_TOKENS = parseInt(process.env.LORE_MAX_TOKENS || '3000', 10);
// Whole-chain budget for one chat turn. 25 s used to cut Kenari off mid-answer
// and every request degraded to the error string.
const LORE_TIMEOUT_MS = parseInt(process.env.LORE_TIMEOUT_MS || '75000', 10);
// A body rejection comes back in milliseconds. Only pay for one retry when the
// first attempt failed fast; retrying a timeout just doubles the wait.
const RETRY_WINDOW_MS = 5000;

// Order of the chat providers. Kenari is fastest from Indonesia; from a
// Hugging Face Space (US egress) it can need 60-100 s for this prompt, so the
// Space sets LORE_PROVIDER_ORDER=groq,kenari,hf instead.
const LORE_PROVIDER_ORDER = (process.env.LORE_PROVIDER_ORDER || 'kenari,groq,hf')
  .split(',')
  .map((p) => p.trim().toLowerCase())
  .filter((p) => p === 'kenari' || p === 'groq' || p === 'hf');

// ── Groq (fallback) ──
// Note: the old default llama-3.3-70b-versatile was shut down 2026-08-16.
// openai/gpt-oss-120b is live as of 2026-09.
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GROQ_API_URL = process.env.GROQ_API_URL || 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_WHISPER_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';

// ── Hugging Face Inference API (final fallback) ──
const HF_TOKEN = process.env.HF_TOKEN || '';
const HF_API_URL = 'https://router.huggingface.co/v1/chat/completions';
// The old defaults (Qwen/Qwen2.5-7B-Instruct-1M and Llama-3.2-11B-Vision) are
// no longer served by any provider on the router: every call returned
// "model_not_supported", so the last link of the chain was dead on arrival.
// These two are listed for this account as of 2026-11-21. Note that the account
// still needs Inference Provider credits; without them the router answers 402.
const HF_CHAT_MODEL = process.env.HF_CHAT_MODEL || 'meta-llama/Llama-3.1-8B-Instruct';
const HF_VISION_MODEL = process.env.HF_VISION_MODEL || 'Qwen/Qwen3-VL-8B-Instruct';
const HF_WHISPER_URL = 'https://api-inference.huggingface.co/models/openai/whisper-large-v3';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

// ── Shared OpenAI-compatible response reader ──
// Tolerates both a normal JSON body and an SSE stream (some gateways stream by
// default). Returns `content` only: `reasoning_content` is the model thinking
// out loud, and treating it as the answer is how the app ended up showing prose
// instead of the JSON the parser expects. A null `content` is a failed attempt,
// not a reply.
async function readChatCompletion(res: Response, timeout: number): Promise<string | null> {
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.includes('text/event-stream')) {
    const data = await res.json() as any;
    const msg = data?.choices?.[0]?.message;
    return msg?.content || null;
  }

  // SSE: accumulate content deltas across `data:` frames, stop at [DONE].
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  const deadline = Date.now() + timeout;

  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split('\n');
    buffer = frames.pop() || '';
    for (const frame of frames) {
      const line = frame.trim();
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        await reader.cancel();
        return content || null;
      }
      try {
        const delta = JSON.parse(payload)?.choices?.[0]?.delta;
        if (delta?.content) content += delta.content;
      } catch { /* ignore malformed frame */ }
    }
  }
  return content || null;
}

interface ChatAttempt {
  text: string | null;
  /** True when the request was rejected quickly (bad body), not slow/timeout. */
  rejectedFast: boolean;
  /** True when the failure may be transient: timeout, reset, 5xx, 429. */
  transient: boolean;
}

async function postChat(
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeout: number,
  label: string
): Promise<ChatAttempt> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) {
      console.error(`[${label}] HTTP ${res.status}: ${await res.text()}`);
      return {
        text: null,
        rejectedFast: Date.now() - started < RETRY_WINDOW_MS,
        transient: res.status >= 500 || res.status === 429,
      };
    }
    return { text: await readChatCompletion(res, timeout), rejectedFast: false, transient: false };
  } catch (err) {
    const name = (err as Error)?.name || '';
    // A timeout or a dropped connection is worth exactly one fresh attempt: the
    // gateway sometimes stalls on a request it answers normally a second later.
    console.error(`[${label}] ${name || 'Error'}:`, (err as Error)?.message || err);
    return { text: null, rejectedFast: false, transient: true };
  }
}

/** A stall longer than this is retried rather than waited out. */
const ATTEMPT_MS = parseInt(process.env.LORE_ATTEMPT_MS || '30000', 10);
const MIN_RETRY_MS = 10_000;

async function callKenari(messages: unknown[], timeout: number, maxTokens?: number): Promise<string | null> {
  if (!KENARI_API_KEY) return null;
  const url = `${KENARI_BASE_URL.replace(/\/+$/, '')}/chat/completions`;

  const tokens = maxTokens ?? LORE_MAX_TOKENS;
  const body: Record<string, unknown> = { model: LORE_MODEL, messages };
  if (tokens) body.max_tokens = tokens;
  if (LORE_REASONING_EFFORT) body.reasoning_effort = LORE_REASONING_EFFORT;

  const started = Date.now();
  const remaining = () => Math.max(0, timeout - (Date.now() - started));

  const first = await postChat(url, KENARI_API_KEY, body, Math.min(timeout, ATTEMPT_MS), 'KENARI');
  if (first.text !== null) return first.text;

  if (LORE_REASONING_EFFORT && first.rejectedFast) {
    // Gateway rejected the body (e.g. reasoning_effort unsupported). Retry minimal.
    console.warn('[KENARI] retrying without reasoning_effort');
    const retry: Record<string, unknown> = { model: LORE_MODEL, messages };
    if (tokens) retry.max_tokens = tokens;
    const budget = remaining();
    if (budget < MIN_RETRY_MS) return null;
    return (await postChat(url, KENARI_API_KEY, retry, budget, 'KENARI')).text;
  }

  if (first.transient) {
    const budget = remaining();
    if (budget < MIN_RETRY_MS) return null;
    console.warn(`[KENARI] retrying after a stall (${Math.round(budget / 1000)}s left)`);
    return (await postChat(url, KENARI_API_KEY, body, budget, 'KENARI')).text;
  }

  return null;
}

async function callGroq(messages: unknown[], timeout: number): Promise<string | null> {
  if (!GROQ_API_KEY) return null;
  const body = { model: GROQ_MODEL, messages, max_tokens: LORE_MAX_TOKENS };
  return (await postChat(GROQ_API_URL, GROQ_API_KEY, body, timeout, 'GROQ')).text;
}

async function callHF(messages: unknown[], model: string, timeout: number): Promise<string | null> {
  if (!HF_TOKEN) return null;
  const body = { model, messages, max_tokens: LORE_MAX_TOKENS };
  return (await postChat(HF_API_URL, HF_TOKEN, body, timeout, 'HF')).text;
}

export async function callLLM(messages: LLMMessage[], timeout = LORE_TIMEOUT_MS): Promise<string | null> {
  // One deadline for the whole chain. Without it each provider got the full
  // budget and a dead gateway could hold the request for minutes.
  const deadline = Date.now() + timeout;
  const left = () => Math.max(0, deadline - Date.now());

  for (const provider of LORE_PROVIDER_ORDER) {
    if (left() < MIN_RETRY_MS) break;
    let out: string | null = null;
    if (provider === 'kenari') {
      out = await callKenari(messages, left());
    } else if (provider === 'groq') {
      out = await callGroq(messages, left());
    } else {
      out = await callHF(messages, HF_CHAT_MODEL, left());
    }
    if (out) return out;
    console.warn(`[LLM] ${provider} unavailable, trying the next provider`);
  }
  return null;
}

export async function transcribeAudio(audioBuffer: ArrayBuffer, mimeType: string, timeout = 30000): Promise<string | null> {
  // Try Groq Whisper first
  try {
    const form = new FormData();
    const blob = new Blob([audioBuffer], { type: mimeType });
    form.append('file', blob, 'audio.wav');
    form.append('model', 'whisper-large-v3');
    form.append('response_format', 'json');

    const res = await fetch(GROQ_WHISPER_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: form,
      signal: AbortSignal.timeout(timeout),
    });
    if (res.ok) {
      const data = await res.json() as any;
      return data?.text || null;
    }
    console.error(`[WHISPER] Groq HTTP ${res.status}: ${await res.text()}`);
  } catch (err) {
    console.error('[WHISPER] Groq Error:', err);
  }

  // Fallback to HF Whisper
  if (!HF_TOKEN) return null;
  console.warn('[WHISPER] Falling back to HF Inference API');
  try {
    const form = new FormData();
    const blob = new Blob([audioBuffer], { type: mimeType });
    form.append('file', blob, 'audio.wav');

    const res = await fetch(HF_WHISPER_URL, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${HF_TOKEN}` },
      body: form,
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) {
      console.error(`[WHISPER] HF HTTP ${res.status}: ${await res.text()}`);
      return null;
    }
    const data = await res.json() as any;
    return data?.text || null;
  } catch (err) {
    console.error('[WHISPER] HF Error:', err);
    return null;
  }
}

export async function callVision(text: string, imageBase64: string, mimeType = 'image/jpeg', systemPrompt = '', timeout = 30000): Promise<string | null> {
  const messages: any[] = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({
    role: 'user',
    content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url: `data:${mimeType};base64,${imageBase64}` } },
    ],
  });

  // 1) Kenari — deepseek-v4-1-flash accepts text + image input.
  //    (Groq's former vision model llama-4-scout was shut down 2026-07-17,
  //    so there is no live Groq vision provider left in the chain.)
  const kenari = await callKenari(messages, timeout, 500);
  if (kenari) return kenari;

  // 2) Hugging Face vision (final fallback)
  if (!HF_TOKEN) return null;
  console.warn('[VISION] Kenari unavailable, falling back to HF Inference API');
  return callHF(messages, HF_VISION_MODEL, timeout);
}
