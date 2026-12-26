import { z } from 'zod';
import { DISMISSALS, EXTRA_TYPES } from '../scoring/rules.js';

// Shape of every scoring command. Unknown fields are refused, so a client cannot send a score, a result or a role.
// Cricket rules are checked by the scoring engine, not here.
const id = z.string().min(1).max(64);
const version = z.number().int().min(0);
const count = z.number().int().min(0).max(20);
const reason = z.string().trim().min(3).max(500);
/** Chosen by the client once per action and sent again on a retry. */
const idempotencyKey = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/, 'use 8 to 100 letters, digits, "-" or "_"');

export const scoringEventSchema = z.strictObject({
  kind: z.enum(['BALL', 'NON_BALL']).optional(),
  batterId: id,
  nonStrikerId: id,
  bowlerId: id,
  batterRuns: count.optional(),
  extraType: z.enum(EXTRA_TYPES).optional(),
  extraRuns: count.optional(),
  noBallRunsType: z.enum(['BYE', 'LEG_BYE']).nullish(),
  isBoundary: z.boolean().optional(),
  crossings: count.nullish(),
  bowlerReplaced: z.boolean().optional(),
  penaltyToBowling: z.boolean().optional(),
  dismissalType: z.enum(Object.keys(DISMISSALS)).nullish(),
  dismissedPlayerId: id.nullish(),
  fielderId: id.nullish(),
});

export const deliveryCommandSchema = z.strictObject({
  matchId: id, inningsId: id, idempotencyKey, expectedVersion: version, event: scoringEventSchema,
});

export const correctionCommandSchema = z.strictObject({
  matchId: id,
  inningsId: id,
  idempotencyKey,
  expectedVersion: version,
  reason,
  corrections: z.array(z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('REPLACE'), deliveryId: id, event: scoringEventSchema }),
    z.strictObject({ action: z.literal('REVERSE'), deliveryId: id }),
  ])).min(1).max(50),
});

/** The openers are checked before an innings starts. The first delivery is what officially records them. */
export const startInningsCommandSchema = z.strictObject({
  matchId: id, expectedVersion: version, strikerId: id, nonStrikerId: id, bowlerId: id,
});
export const completeInningsCommandSchema = z.strictObject({
  matchId: id, inningsId: id, expectedVersion: version, noBatterAvailable: z.boolean().optional(),
});
export const completeMatchCommandSchema = z.strictObject({ matchId: id, expectedVersion: version });
export const endMatchEarlyCommandSchema = z.strictObject({ matchId: id, expectedVersion: version, reason });
