import { applyEvent, createInnings } from '../../src/scoring/engine.js';
import { FORMAT_RULES } from '../../src/scoring/rules.js';
import { complete } from './scoring.js';

/** Plays innings through the scoring service. `sides` are the two playing XIs in batting order. Every innings but the last is completed. */
export async function playMatch({ scoring, actor, matchId, sides, innings: scripts, keyPrefix, format = 'T20I' }) {
  let version = 0;
  let n = 0;
  for (const [i, events] of scripts.entries()) {
    const [batting, bowling] = i === 0 ? sides : [...sides].reverse();
    const started = await scoring.startInnings({ actor, input: { matchId, expectedVersion: version, strikerId: batting[0], nonStrikerId: batting[1], bowlerId: bowling[0] } });
    let { innings } = started;
    version = started.matchVersion;
    let state = createInnings({ rules: FORMAT_RULES[format], battingXI: batting, bowlingXI: bowling, target: innings.target });
    for (const e of events) {
      const event = complete(state, e);
      n += 1;
      ({ innings, matchVersion: version } = await scoring.recordDelivery({ actor, input: { matchId, inningsId: innings.inningsId, idempotencyKey: `${keyPrefix}-${n}`, expectedVersion: innings.version, event } }));
      state = applyEvent(state, event);
    }
    if (i < scripts.length - 1) ({ matchVersion: version } = await scoring.completeInnings({ actor, input: { matchId, inningsId: innings.inningsId, expectedVersion: innings.version } }));
  }
  return version;
}
