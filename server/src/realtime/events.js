import { z } from 'zod';

/**
 * The versioned contract for live match events. `sequence` is the match version the change produced: it starts at 1 and
 * rises by exactly one per saved change, so a consumer can tell a duplicate, a late event and a gap apart.
 * `payload.state` is the whole public score after the change, so the newest event alone is enough to show the match.
 */
export const EVENT_VERSION = 1;

export const eventSchema = z.object({
  eventId: z.string(),
  matchId: z.string(),
  inningsId: z.string().nullable(),
  type: z.string(),
  sequence: z.number().int().positive(),
  timestamp: z.string(),
  version: z.number().int(),
  payload: z.record(z.string(), z.unknown()),
});

/** A stored MatchEvent or OutboxEvent row as the event clients receive. */
export function toEvent(row) {
  const { inningsId = null, ...payload } = row.payload;
  return {
    eventId: row.id, matchId: row.matchId, inningsId, type: row.eventType, sequence: row.sequence,
    timestamp: row.createdAt.toISOString(), version: row.version, payload,
  };
}

/**
 * Saves one event in the caller's transaction: once in the permanent match log, once in the outbox for publishing. Both
 * share an id. If the transaction rolls back, neither exists.
 */
export async function saveEvent(tx, { id, matchId, sequence, type, inningsId = null, payload, createdAt }) {
  const data = { id, matchId, sequence, eventType: type, version: EVENT_VERSION, payload: { inningsId, ...payload }, createdAt };
  await tx.matchEvent.create({ data });
  await tx.outboxEvent.create({ data });
}

/** Reads the permanent log in PostgreSQL, which is the source for replay and recovery. */
export function createEventLog(db) {
  return {
    after: async (matchId, sequence, take = 200) => (await db.matchEvent.findMany({
      where: { matchId, sequence: { gt: sequence } }, orderBy: { sequence: 'asc' }, take,
    })).map(toEvent),
    latest: async (matchId) => {
      const row = await db.matchEvent.findFirst({ where: { matchId }, orderBy: { sequence: 'desc' } });
      return row && toEvent(row);
    },
  };
}
