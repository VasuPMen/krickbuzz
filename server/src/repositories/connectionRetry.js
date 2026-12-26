import { AppError } from '../utils/AppError.js';

/**
 * Bounded retry for transient database connection failures.
 *
 * Prisma codes that mean the connection failed, not that a query was rejected:
 * - P1001: can't reach the database server
 * - P1002: the server was reached but did not answer in time
 * - P1017: the server closed the connection
 * Every other code (constraint violations, validation, business rules) is a real answer and is never retried.
 */
export const TRANSIENT_CONNECTION_CODES = Object.freeze(new Set(['P1001', 'P1002', 'P1017']));

export const MAX_ATTEMPTS = 3;
export const BASE_DELAY_MS = 50;

/** Prisma's message when an interactive transaction could not start in its wait window. Verified on the test branch. */
const TRANSACTION_NOT_STARTED = 'Unable to start a transaction in the given time';

export function isTransientConnectionError(error) {
  return typeof error?.code === 'string' && TRANSIENT_CONNECTION_CODES.has(error.code);
}

/** Reported when reads or pre-start writes exhaust their retries. No side effects occurred. */
export function databaseUnavailable() {
  return new AppError(503, 'DATABASE_UNAVAILABLE', 'The service is temporarily unavailable. Please try again shortly.');
}

/**
 * Reported when a write may have started or committed before the connection failed. The client must
 * check the current state rather than repeat the request, because repeating could duplicate the change.
 */
export function databaseOutcomeUnknown() {
  return new AppError(
    503,
    'DATABASE_OUTCOME_UNKNOWN',
    'The change may or may not have been saved. Check the current state before trying again.',
  );
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function backoff(attempt, baseDelayMs, random) {
  // Exponential backoff with jitter: base * 2^(attempt-1) plus a random 0..base.
  return baseDelayMs * 2 ** (attempt - 1) + Math.floor(random() * baseDelayMs);
}

/**
 * Read-only operations. Runs `operation` up to MAX_ATTEMPTS times, retrying only transient connection errors.
 * Safe because a read has no side effects.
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
        onRetry?.({ attempt, exhausted: true, code: error.code, kind: 'read' });
        throw databaseUnavailable();
      }
      const delay = backoff(attempt, baseDelayMs, random);
      onRetry?.({ attempt, exhausted: false, code: error.code, kind: 'read', delay });
      await sleep(delay);
    }
  }
}

/**
 * Write operations. Runs `body` inside one interactive transaction.
 *
 * A failure is retried only when the body was never entered, which the wrapper observes directly:
 * - no statement of the body can have run, and nothing can have committed;
 * - the failure is a transient connection error, or Prisma's "unable to start a transaction" (P2028).
 *
 * Once the body has been entered, the outcome is not known to the application. A connection failure
 * (or an expired transaction) at that point is reported as DATABASE_OUTCOME_UNKNOWN and is never repeated.
 * An ordinary application error thrown by the body has already been rolled back, and it propagates unchanged.
 */
export async function runSafeTransaction(prisma, body, {
  maxAttempts = MAX_ATTEMPTS,
  baseDelayMs = BASE_DELAY_MS,
  sleep = defaultSleep,
  random = Math.random,
  onRetry,
} = {}) {
  for (let attempt = 1; ; attempt += 1) {
    let entered = false;
    try {
      return await prisma.$transaction(async (tx) => {
        entered = true;
        return body(tx);
      });
    } catch (error) {
      if (entered) {
        const connectionLost = isTransientConnectionError(error);
        // Any P2028 after the body started means Prisma closed or lost the transaction. The outcome is unknown.
        const expired = error?.code === 'P2028';
        if (connectionLost || expired) {
          onRetry?.({ attempt, exhausted: true, code: error.code, kind: 'write', outcome: 'unknown' });
          throw databaseOutcomeUnknown();
        }
        throw error;
      }
      const notStarted = error?.code === 'P2028' && String(error.message).includes(TRANSACTION_NOT_STARTED);
      if (!isTransientConnectionError(error) && !notStarted) throw error;
      if (attempt >= maxAttempts) {
        onRetry?.({ attempt, exhausted: true, code: error.code, kind: 'write', outcome: 'not_started' });
        throw databaseUnavailable();
      }
      const delay = backoff(attempt, baseDelayMs, random);
      onRetry?.({ attempt, exhausted: false, code: error.code, kind: 'write', outcome: 'not_started', delay });
      await sleep(delay);
    }
  }
}

const READ_METHODS = new Set(['findUnique', 'findFirst', 'findMany', 'count']);

/**
 * Wraps a Prisma client so that its read methods (findUnique, findFirst, findMany, count) retry
 * transient connection errors. Transactions, $transaction itself and every write method are passed through
 * untouched: writes are decided by runSafeTransaction, never here.
 */
export function withReadRetry(prisma, options = {}) {
  const retriedModel = (model) => new Proxy(model, {
    get(target, prop) {
      const value = target[prop];
      if (READ_METHODS.has(prop) && typeof value === 'function') {
        return (args) => withConnectionRetry(() => value.call(target, args), options);
      }
      return value;
    },
  });
  return new Proxy(prisma, {
    get(target, prop) {
      const value = target[prop];
      const looksLikeModel = value !== null && typeof value === 'object' && typeof value.findUnique === 'function';
      return looksLikeModel ? retriedModel(value) : value;
    },
  });
}
