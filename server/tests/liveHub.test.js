import { describe, it, expect } from 'vitest';
import { createHub } from '../src/realtime/hub.js';
import { eventSchema, toEvent } from '../src/realtime/events.js';
import { canWatchMatch } from '../src/security/policies.js';

// Ordering rules of the live hub, without a network or database.
const event = (sequence, matchId = 'm') => toEvent({ id: `e${sequence}`, matchId, sequence, eventType: 'DELIVERY_RECORDED', version: 1, createdAt: new Date(0), payload: { inningsId: 'i', state: { total: sequence } } });

function setup(stored = 0) {
  const rows = Array.from({ length: stored }, (_, i) => event(i + 1));
  const reads = { count: 0 };
  const log = {
    after: async (matchId, sequence, take = 200) => { reads.count += 1; return rows.filter((e) => e.matchId === matchId && e.sequence > sequence).slice(0, take); },
    latest: async (matchId) => rows.filter((e) => e.matchId === matchId).at(-1) ?? null,
  };
  const hub = createHub({ log, readStatus: async () => 'READY' });
  const viewer = () => { const got = []; return { got, send: (m) => got.push(m), isOpen: () => true, seen: () => got.filter((m) => m.type === 'event').map((m) => m.event.sequence) }; };
  return { rows, reads, log, hub, viewer };
}

describe('live hub', () => {
  it('delivers the next event straight away, without reading the database', async () => {
    const { rows, reads, hub, viewer } = setup(2);
    const v = viewer();
    await hub.subscribe(v, 'm');
    expect(v.got).toMatchObject([{ type: 'subscribed', sequence: 2, state: { total: 2 } }]);
    rows.push(event(3));
    await hub.publish(event(3));
    expect(v.seen()).toEqual([3]);
    expect(reads.count).toBe(0);
  });

  it('drops duplicates and late events, and fills a gap before anything newer', async () => {
    const { rows, hub, viewer } = setup(1);
    const v = viewer();
    await hub.subscribe(v, 'm');
    rows.push(event(2), event(3), event(4));
    await Promise.all([4, 2, 3, 4, 1].map((n) => hub.publish(event(n))));
    expect(v.seen()).toEqual([2, 3, 4]);
    // The missing ones never arrive on their own: they must come from the log.
    rows.push(event(5), event(6), event(7));
    await hub.publish(event(7));
    expect(v.seen()).toEqual([2, 3, 4, 5, 6, 7]);
  });

  it('replays what a returning viewer missed, but only the current state after a very long absence', async () => {
    const { hub, viewer } = setup(250);
    const [recent, old, ahead] = [viewer(), viewer(), viewer()];
    await hub.subscribe(recent, 'm', 247);
    await hub.subscribe(old, 'm', 3);
    await hub.subscribe(ahead, 'm', 9999);
    expect(recent.seen()).toEqual([248, 249, 250]);
    expect([old.seen(), ahead.seen()]).toEqual([[], []]);
    for (const v of [recent, old, ahead]) expect(v.got.at(-1)).toMatchObject({ type: 'subscribed', sequence: 250, state: { total: 250 } });
  });

  it('keeps matches apart, and catches up by itself after a failed database read', async () => {
    const { rows, log, hub, viewer } = setup(1);
    const [v, other] = [viewer(), viewer()];
    await hub.subscribe(v, 'm');
    await hub.subscribe(other, 'n');
    expect(other.got).toMatchObject([{ sequence: 0, state: { status: 'READY', innings: [] } }]);
    rows.push(event(2), event(3));
    const read = log.after;
    log.after = async () => { throw new Error('database away'); };
    await hub.publish(event(3));
    expect(v.seen()).toEqual([]);
    log.after = read;
    await hub.reconcile();
    expect([v.seen(), other.seen()]).toEqual([[2, 3], []]);
    await hub.unsubscribe(v, 'm');
    await hub.unsubscribe(other, 'n');
    expect(hub.watchedMatches()).toBe(0);
  });

  it('events follow the versioned contract', () => {
    expect(eventSchema.parse(event(5))).toEqual({
      eventId: 'e5', matchId: 'm', inningsId: 'i', type: 'DELIVERY_RECORDED', sequence: 5, timestamp: '1970-01-01T00:00:00.000Z', version: 1, payload: { state: { total: 5 } },
    });
  });

  it.each([['USER', true, true], ['SUPER_ADMIN', true, true], ['ADMIN', true, false], ['SCORING_OPERATOR', true, false], ['OTHER', false, false]])(
    '%s: may watch an own match %s, someone else\'s %s', (role, own, others) => {
      expect(canWatchMatch({ id: 'me', role }, { createdById: 'me', operatorId: 'me' })).toBe(own);
      expect(canWatchMatch({ id: 'me', role }, { createdById: 'x', operatorId: 'y' })).toBe(others);
      expect(canWatchMatch({ role }, { createdById: undefined, operatorId: undefined })).toBe(false);
    });
});
