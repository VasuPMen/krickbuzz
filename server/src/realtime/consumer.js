import { eventSchema } from './events.js';
import { withTimeout } from '../utils/withTimeout.js';

/**
 * Reads the Redis Stream and hands each event to this process. Every API process needs every event for its own viewers, so
 * each reads the whole stream; a consumer group would split the events between them. It starts at the newest entry, because
 * anything older comes from PostgreSQL. `onUp` and `onDown` report whether live events can be relied on right now.
 *
 * An event ends the wait at once. Waiting 20 seconds when nothing happens keeps an idle server at about 130,000 Redis
 * commands a month; at 5 seconds it would use the whole free Upstash allowance of 500,000.
 */
export function createConsumer({ redis, stream, logger, onEvent, onUp, onDown, blockMs = 20_000, retryMs = 500, maxRetryMs = 10_000 }) {
  let connection = null;
  let lastId = null;
  let stopped = false;
  let loop = null;
  let wakeUp = null;
  const pause = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); wakeUp = () => { clearTimeout(t); resolve(); }; });

  async function read() {
    // A blocking read occupies its connection, so it cannot share the publisher's.
    if (!connection) {
      connection = redis.duplicate({ lazyConnect: true, retryStrategy: null });
      connection.on('error', () => {}); // Reported once by the loop below.
      await connection.connect();
    }
    if (lastId === null) lastId = (await connection.xrevrange(stream, '+', '-', 'COUNT', 1))[0]?.[0] ?? '0-0';
    onUp();
    // A dead connection may never answer, so waiting is limited too.
    const reply = await withTimeout(connection.xread('COUNT', 100, 'BLOCK', blockMs, 'STREAMS', stream, lastId), blockMs + 5000);
    for (const [id, fields] of reply?.[0]?.[1] ?? []) {
      lastId = id;
      const event = parse(fields);
      if (event) onEvent(event);
      else logger?.warn({ scope: 'live' }, 'ignored an unreadable stream entry');
    }
  }

  function parse(fields) {
    try {
      return eventSchema.parse(JSON.parse(fields[fields.indexOf('event') + 1]));
    } catch {
      return null;
    }
  }

  async function run() {
    let failures = 0;
    while (!stopped) {
      try {
        await read();
        failures = 0;
      } catch (error) {
        connection?.disconnect();
        connection = null;
        if (stopped) return;
        if (failures === 0) logger?.warn({ scope: 'live', errorName: error.name }, 'live event stream interrupted');
        onDown();
        await pause(Math.min(retryMs * 2 ** failures, maxRetryMs));
        failures += 1;
      }
    }
  }

  return {
    start() { loop ??= run(); },
    async stop() { stopped = true; wakeUp?.(); connection?.disconnect(); await loop; },
  };
}
