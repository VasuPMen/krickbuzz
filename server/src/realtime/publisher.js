import { runSafeTransaction } from '../repositories/connectionRetry.js';
import { toEvent } from './events.js';

/** Any fixed number: it names the database lock that lets one publisher work at a time across all API processes. */
const PUBLISHER_LOCK = 7_204_118;
const STREAM_LENGTH = 10_000;
/** Below Prisma's 5 second transaction limit, so what was published is always recorded. */
const BATCH_TIME_MS = 3000;

/**
 * Copies committed outbox events to a Redis Stream, in order for each match.
 *
 * Redis and PostgreSQL cannot commit together. An event is marked published only after Redis accepted it, so a crash in
 * between publishes it again. Consumers ignore a sequence they already have. The first failure stops the batch, so a later
 * event of a match never overtakes an earlier one.
 *
 * It works when woken by a saved score, at startup, and with growing pauses after a failure. While matches are being
 * scored it also sweeps for events left by another process. An idle server does not poll, so the database can sleep.
 */
export function createPublisher({ prisma, redis, stream, logger, batchSize = 100, sweepMs = 15_000, activeMs = 600_000, retryMs = 500, maxRetryMs = 30_000 }) {
  let timer = null;
  let running = null;
  let again = false;
  let stopped = false;
  let failures = 0;
  let lastActivity = Date.now();

  const publishBatch = () => runSafeTransaction(prisma, async (tx) => {
    const [{ locked }] = await tx.$queryRaw`SELECT pg_try_advisory_xact_lock(${PUBLISHER_LOCK}::bigint) AS locked`;
    if (!locked) return { published: 0, more: false, failed: false, busy: true };
    // By sequence, not by time: a transaction that waited for the match lock has an earlier start time.
    const rows = await tx.outboxEvent.findMany({ where: { publishedAt: null }, orderBy: [{ matchId: 'asc' }, { sequence: 'asc' }], take: batchSize });
    const done = [];
    const started = Date.now();
    let failed = false;
    for (const row of rows) {
      if (Date.now() - started > BATCH_TIME_MS) break;
      try {
        await withTimeout(redis.xadd(stream, 'MAXLEN', '~', STREAM_LENGTH, '*', 'event', JSON.stringify(toEvent(row))), 1500);
        done.push(row.id);
      } catch (error) {
        failed = true;
        logger?.warn({ scope: 'outbox', errorName: error.name, attempts: row.attempts + 1 }, 'event not published yet');
        await tx.outboxEvent.update({ where: { id: row.id }, data: { attempts: { increment: 1 }, lastError: String(error.name).slice(0, 100) } });
        break;
      }
    }
    if (done.length > 0) await tx.outboxEvent.updateMany({ where: { id: { in: done } }, data: { publishedAt: new Date(), lastError: null } });
    return { published: done.length, more: done.length < rows.length || rows.length === batchSize, failed, busy: false };
  });

  async function drain() {
    let result;
    do {
      again = false;
      try {
        result = await publishBatch();
      } catch (error) {
        logger?.warn({ scope: 'outbox', errorName: error.name, code: error.code }, 'outbox could not be read');
        result = { published: 0, more: true, failed: true };
      }
      if (result.published > 0) lastActivity = Date.now();
    } while (!stopped && !result.failed && !result.busy && (result.more || again));
    failures = result.failed ? failures + 1 : 0;
    if (stopped) return;
    if (result.failed) schedule(Math.min(retryMs * 2 ** (failures - 1), maxRetryMs));
    else if (result.busy) schedule(retryMs);
    else if (Date.now() - lastActivity < activeMs) schedule(sweepMs);
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
    timer.unref?.();
  }

  function run() {
    if (stopped) return running;
    clearTimeout(timer);
    if (running) again = true;
    else running = drain().finally(() => { running = null; if (again && !stopped) run(); });
    return running;
  }

  return {
    start: run,
    /** Called after a score was committed. */
    wake() { lastActivity = Date.now(); return run(); },
    async stop() { stopped = true; clearTimeout(timer); await running; },
  };
}

export function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
