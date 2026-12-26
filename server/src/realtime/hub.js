/** More missed events than this are skipped: the snapshot that follows already holds the current score. */
const MAX_REPLAY = 200;

/**
 * Keeps every viewer of a match on the same, gap-free sequence of events.
 *
 * Work on one match runs one step at a time. Each viewer remembers the last sequence it was sent and only ever receives the
 * next one: a duplicate or late event is dropped, and a gap is filled from the PostgreSQL log before anything newer is sent.
 */
export function createHub({ log, readStatus, logger }) {
  const channels = new Map(); // matchId -> { viewers: Map<viewer, lastSequence>, tail: Promise }

  function enqueue(matchId, task) {
    let channel = channels.get(matchId);
    if (!channel) channels.set(matchId, channel = { viewers: new Map(), tail: Promise.resolve(), waiting: 0 });
    channel.waiting += 1;
    const result = channel.tail.then(() => task(channel)).finally(() => {
      channel.waiting -= 1;
      if (channel.viewers.size === 0 && channel.waiting === 0) channels.delete(matchId);
    });
    channel.tail = result.catch(() => {});
    return result;
  }

  function send(channel, events) {
    for (const [viewer, last] of channel.viewers) {
      let position = last;
      for (const event of events) {
        if (event.sequence !== position + 1) continue;
        viewer.send({ type: 'event', event });
        position = event.sequence;
      }
      channel.viewers.set(viewer, position);
    }
  }

  /** Brings every viewer of a match up to date. `event` saves a database read when it is simply the next one. */
  const advance = (matchId, event) => enqueue(matchId, async (channel) => {
    if (channel.viewers.size === 0) return;
    const behind = () => Math.min(...channel.viewers.values());
    if (event && behind() >= event.sequence) return;
    if (event && behind() === event.sequence - 1) return send(channel, [event]);
    for (;;) {
      const missed = await log.after(matchId, behind());
      send(channel, missed);
      if (missed.length < MAX_REPLAY || channel.viewers.size === 0) return;
    }
  }).catch((error) => logger?.warn({ scope: 'live', errorName: error.name, code: error.code }, 'match could not be brought up to date yet'));

  return {
    /** An event arrived from Redis. Nothing happens unless someone here watches that match. */
    publish: (event) => (channels.has(event.matchId) ? advance(event.matchId, event) : Promise.resolve()),

    /** Checks every watched match against PostgreSQL. This is what keeps viewers current while Redis is away. */
    reconcile: () => Promise.all([...channels.keys()].map((matchId) => advance(matchId, null))),

    /**
     * Starts a subscription. A returning viewer first gets the events it missed, in order. Everyone then gets the current
     * official state and its sequence, and live events continue from there.
     */
    subscribe: (viewer, matchId, lastSequence = null) => enqueue(matchId, async (channel) => {
      const latest = await log.latest(matchId);
      const sequence = latest?.sequence ?? 0;
      if (lastSequence !== null && lastSequence < sequence && sequence - lastSequence <= MAX_REPLAY) {
        for (const event of await log.after(matchId, lastSequence)) if (event.sequence <= sequence) viewer.send({ type: 'event', event });
      }
      viewer.send({ type: 'subscribed', matchId, sequence, state: latest?.payload.state ?? { status: await readStatus(matchId), innings: [], result: null } });
      if (viewer.isOpen()) channel.viewers.set(viewer, sequence);
    }),

    unsubscribe: (viewer, matchId) => enqueue(matchId, async (channel) => { channel.viewers.delete(viewer); }),
    watchedMatches: () => channels.size,
  };
}
