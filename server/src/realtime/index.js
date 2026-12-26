import { withReadRetry } from '../repositories/connectionRetry.js';
import { createConsumer } from './consumer.js';
import { createEventLog } from './events.js';
import { createHub } from './hub.js';
import { createPublisher } from './publisher.js';
import { createSocketServer } from './socketServer.js';
import { createWorker } from './worker.js';
import { createMatchNotifications } from '../services/matchNotifications.service.js';

/**
 * Live match updates for one API process: publishes the outbox to Redis, reads the stream, and serves viewers over
 * WebSocket. It also turns match events into notifications, which needs no Redis. PostgreSQL stays the source of truth. While Redis is down or not configured, viewers are kept current by
 * checking PostgreSQL directly, more slowly but without losing anything.
 */
export function createRealtime({ server, config, auth, prisma, redis, logger, options = {} }) {
  const db = withReadRetry(prisma);
  const stream = `krikbuzz:${config.NODE_ENV}:match-events`;
  const readStatus = async (matchId) => (await db.match.findUnique({ where: { id: matchId }, select: { status: true } }))?.status ?? null;
  const hub = createHub({ log: createEventLog(db), readStatus, logger });
  const { reconcileMs = 15_000, reconcileWithoutRedisMs = 2000 } = options;
  let live = false;
  let timer = null;
  let stopped = false;

  function schedule() {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(async () => { await hub.reconcile(); schedule(); }, live ? reconcileMs : reconcileWithoutRedisMs);
    timer.unref?.();
  }

  const publisher = redis && createPublisher({ prisma, redis, stream, logger, ...options.publisher });
  const consumer = redis && createConsumer({
    redis, stream, logger, onEvent: hub.publish, ...options.consumer,
    // Events may have passed while the stream was away, so check once as soon as it is back.
    onUp: () => { if (!live) { live = true; hub.reconcile(); schedule(); } },
    onDown: () => { if (live) { live = false; schedule(); } },
  });
  const notifier = createWorker({ step: createMatchNotifications({ prisma, logger }).step, ...options.notifier });
  const sockets = createSocketServer({ server, auth, prisma: db, hub, allowedOrigin: config.FRONTEND_URL, logger, ...options.sockets });

  return {
    hub, sockets, publisher, notifier,
    start() { publisher?.start(); notifier.start(); consumer?.start(); schedule(); },
    /** Called after a score was committed. Never delays or fails the request that saved it. */
    scoreSaved() { publisher?.wake(); notifier.wake(); },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      sockets.stop();
      await Promise.all([publisher?.stop(), consumer?.stop(), notifier.stop()]);
    },
  };
}
