import { AppError } from '../utils/AppError.js';

/**
 * Prisma codes that mean the database connection failed, not that a query was rejected:
 * - P1001: can't reach the database server
 * - P1002: the server was reached but did not answer in time
 * - P1017: the server closed the connection
 * Every other code (constraint violations, validation, business rules) is a real answer and is never retried.
 */
export const TRANSIENT_CONNECTION_CODES = Object.freeze(new Set(['P1001', 'P1002', 'P1017']));

export const MAX_ATTEMPTS = 3;
export const BASE_DELAY_MS = 50;

export function isTransientConnectionError(error) {
  return typeof error?.code === 'string' && TRANSIENT_CONNECTION_CODES.has(error.code);
}

/** Reported to the client when connection retries are exhausted. Distinct from application errors. */
export function databaseUnavailable() {
  return new AppError(503, 'DATABASE_UNAVAILABLE', 'The authentication service is temporarily unavailable. Please try again shortly.');
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `operation` with at most MAX_ATTEMPTS attempts. Only transient connection errors are retried.
 * Backoff is exponential with jitter: BASE * 2^(attempt-1) plus a random 0..BASE.
 *
 * The caller must make `operation` safe to repeat. For rotation, this holds because the SQL function
 * is atomic and the retry sees the outcome of any earlier attempt that committed.
 */
export async function withConnectionRetry(operation, {
  maxAttempts = MAX_ATTEMPTS,
  baseDelayMs = BASE_DELAY_MS,
  sleep = defaultSleep,
  random = Math.random,
  onRetry,
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (!isTransientConnectionError(error)) throw error;
      if (attempt >= maxAttempts) {
        onRetry?.({ attempt, exhausted: true, code: error.code });
        throw databaseUnavailable();
      }
      const delay = baseDelayMs * 2 ** (attempt - 1) + Math.floor(random() * baseDelayMs);
      onRetry?.({ attempt, exhausted: false, code: error.code, delay });
      await sleep(delay);
    }
  }
}
