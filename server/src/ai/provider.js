import { ChatGroq } from '@langchain/groq';
import { ChatGoogleGenerativeAI } from '@langchain/google-genai';
import { withTimeout } from '../utils/withTimeout.js';

/** Every configured provider failed. The caller falls back to official figures. */
export class AiUnavailableError extends Error {
  constructor() { super('No AI provider answered'); this.name = 'AiUnavailableError'; }
}

const BUILD = {
  groq: (config) => config.GROQ_API_KEY && config.GROQ_MODEL && new ChatGroq({ apiKey: config.GROQ_API_KEY, model: config.GROQ_MODEL, temperature: 0, maxRetries: 0 }),
  gemini: (config) => config.GEMINI_API_KEY && config.GEMINI_MODEL && new ChatGoogleGenerativeAI({ apiKey: config.GEMINI_API_KEY, model: config.GEMINI_MODEL, temperature: 0, maxRetries: 0 }),
};

/** The configured models, the chosen provider first and the other as its fallback. */
export function createModels(config) {
  const order = config.AI_PROVIDER === 'gemini' ? ['gemini', 'groq'] : ['groq', 'gemini'];
  return order.map((name) => ({ name, model: BUILD[name](config) })).filter((m) => m.model);
}

const statusOf = (error) => error?.status ?? error?.response?.status ?? null;
/** Worth one more try with the same provider: overloaded, a server fault, or an answer in the wrong shape. */
const canRetry = (error) => error.name === 'BadShapeError' || statusOf(error) >= 500;

/**
 * Asks a model for an answer in a fixed shape. Each provider gets a time limit and at most two tries, then the next one is
 * used. Logs who answered, how long it took and the token count, never the question, the answer or a provider's error text.
 */
export function createAsk({ models, logger, timeoutMs = 15_000, tries = 2 }) {
  async function once({ name, model }, { schema, purpose, messages, signal }) {
    const limit = AbortSignal.timeout(timeoutMs);
    const call = model.withStructuredOutput(schema, { name: purpose, includeRaw: true }).invoke(messages, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
    // The signal asks the library to stop. This stops waiting even if it does not.
    const { raw, parsed } = await withTimeout(call, timeoutMs + 500);
    const checked = schema.safeParse(parsed);
    if (!checked.success) throw Object.assign(new Error('unexpected answer shape'), { name: 'BadShapeError' });
    return { data: checked.data, provider: name, tokens: raw?.usage_metadata?.total_tokens ?? null };
  }
  return async function ask(request) {
    for (const entry of models) {
      for (let attempt = 1; attempt <= tries; attempt += 1) {
        const started = Date.now();
        const log = { scope: 'ai', provider: entry.name, purpose: request.purpose, attempt };
        try {
          const answer = await once(entry, request);
          logger?.info({ ...log, ms: Date.now() - started, tokens: answer.tokens }, 'ai answered');
          return answer;
        } catch (error) {
          logger?.warn({ ...log, ms: Date.now() - started, errorName: error?.name, status: statusOf(error) }, 'ai request failed');
          if (request.signal?.aborted) throw new AiUnavailableError();
          if (!canRetry(error)) break;
        }
      }
    }
    throw new AiUnavailableError();
  };
}
