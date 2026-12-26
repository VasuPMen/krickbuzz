import { applyEvent, canBat, createInnings } from '../../src/scoring/engine.js';
import { FORMAT_RULES } from '../../src/scoring/rules.js';

// Test-only helpers for building scoring events. Player ids are made up.
export const XI_A = Array.from({ length: 11 }, (_, i) => `a${i + 1}`);
export const XI_B = Array.from({ length: 11 }, (_, i) => `b${i + 1}`);

export const newInnings = (options = {}) => createInnings({ rules: FORMAT_RULES.T20I, battingXI: XI_A, bowlingXI: XI_B, ...options });

/** Who should be at each end: the batters in place, then the next in the batting order. */
export function batters(state) {
  const waiting = state.battingXI.filter((id) => !Object.hasOwn(state.batters, id) && id !== state.striker && id !== state.nonStriker);
  const batterId = state.striker ?? waiting.shift();
  return { batterId, nonStrikerId: state.nonStriker ?? waiting.shift() };
}

/** A bowler who may bowl the next ball: the one bowling this over, or the first with overs left. */
export function bowler(state) {
  return state.over.bowlers.at(-1) ?? state.bowlingXI.find((id) => !state.previousOverBowlers.includes(id)
    && (state.bowlers[id]?.oversStarted ?? 0) < state.rules.maxOversPerBowler);
}

/** Completes an event with the expected players. `out: 'striker' | 'nonStriker'` names the dismissed end. */
export function complete(state, event = {}) {
  const { out, ...rest } = event;
  const pair = batters(state);
  const filled = { ...pair, bowlerId: bowler(state), ...rest };
  if (out) filled.dismissedPlayerId = out === 'striker' ? filled.batterId : filled.nonStrikerId;
  return filled;
}

/** Plays events in order. A number is that many runs off the bat. */
export function play(state, ...events) {
  return events.flat().reduce((current, e) => applyEvent(current, complete(current, typeof e === 'number' ? { batterRuns: e } : e)), state);
}

export const dots = (count) => Array(count).fill(0);
export const WIDE = { extraType: 'WIDE', extraRuns: 1 };
export const NO_BALL = { extraType: 'NO_BALL', extraRuns: 1 };
export const BOWLED = { dismissalType: 'BOWLED', out: 'striker' };

/** Small seeded generator, so a failing random match can be replayed exactly. */
export function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One random, varied event for the current state. It may break a chase rule near the target; callers handle that. */
export function randomEvent(state, random, { wicketRate = 0.05 } = {}) {
  const pick = (list) => list[Math.floor(random() * list.length)];
  const base = complete(state);
  const retired = state.battingXI.filter((id) => state.batters[id]?.status === 'RETIRED_NOT_OUT' && canBat(state, id));
  // A side with nobody left to come in brings back a retired batter; otherwise sometimes.
  for (const end of ['batterId', 'nonStrikerId']) {
    const vacant = end === 'batterId' ? state.striker === null : state.nonStriker === null;
    if (vacant && state.partnerships.length > 0 && retired.length > 0 && (base[end] === undefined || random() < 0.3)) base[end] = retired.shift();
  }
  if (state.over.bowlers.length === 0) {
    const free = state.bowlingXI.filter((id) => !state.previousOverBowlers.includes(id) && (state.bowlers[id]?.oversStarted ?? 0) < state.rules.maxOversPerBowler);
    // Bowl the least-used first, so the bowling side never runs out of overs.
    free.sort((x, y) => (state.bowlers[x]?.oversStarted ?? 0) - (state.bowlers[y]?.oversStarted ?? 0));
    base.bowlerId = pick(free.slice(0, 3));
  }
  const roll = random();
  if (roll < 0.004) return { ...base, kind: 'NON_BALL', extraType: 'PENALTY', extraRuns: 5, penaltyToBowling: random() < 0.5 };
  if (roll < 0.006 && state.battingXI.some((id) => !state.batters[id] && id !== base.batterId && id !== base.nonStrikerId)) {
    return { ...base, kind: 'NON_BALL', dismissalType: 'RETIRED_NOT_OUT', dismissedPlayerId: pick([base.batterId, base.nonStrikerId]) };
  }
  if (roll < 0.007) return { ...base, kind: 'NON_BALL', dismissalType: 'RUN_OUT', dismissedPlayerId: base.nonStrikerId, fielderId: base.bowlerId };
  const wicket = random() < wicketRate;
  const type = pick(['NONE', 'NONE', 'NONE', 'NONE', 'NONE', 'NONE', 'NONE', 'WIDE', 'NO_BALL', 'BYE', 'LEG_BYE']);
  if (wicket) {
    if (random() < 0.3) {
      const runs = pick([0, 0, 1, 2]);
      return {
        ...base, dismissalType: 'RUN_OUT', dismissedPlayerId: pick([base.batterId, base.nonStrikerId]), fielderId: pick(state.bowlingXI),
        batterRuns: runs, crossings: runs + pick([0, 1]),
      };
    }
    if (!state.freeHit) {
      const dismissalType = pick(['BOWLED', 'CAUGHT', 'LBW', 'STUMPED', 'HIT_WICKET']);
      const wide = (dismissalType === 'STUMPED' || dismissalType === 'HIT_WICKET') && random() < 0.4 ? WIDE : {};
      const fielderId = dismissalType === 'CAUGHT' ? pick(state.bowlingXI) : null;
      return { ...base, ...wide, dismissalType, dismissedPlayerId: base.batterId, fielderId };
    }
  }
  if (type === 'WIDE') return { ...base, extraType: type, ...pick([{ extraRuns: 1 }, { extraRuns: 1 }, { extraRuns: 2 }, { extraRuns: 5, isBoundary: true }]) };
  if (type === 'NO_BALL') {
    return { ...base, extraType: type, ...pick([{ extraRuns: 1 }, { extraRuns: 1, batterRuns: 1 }, { extraRuns: 1, batterRuns: 6, isBoundary: true },
      { extraRuns: 3, noBallRunsType: 'BYE' }, { extraRuns: 2, noBallRunsType: 'LEG_BYE' }]) };
  }
  if (type !== 'NONE') return { ...base, extraType: type, ...pick([{ extraRuns: 1 }, { extraRuns: 2 }, { extraRuns: 4, isBoundary: true }]) };
  return { ...base, ...pick([{}, {}, {}, { batterRuns: 1 }, { batterRuns: 1 }, { batterRuns: 1 }, { batterRuns: 2 }, { batterRuns: 3 },
    { batterRuns: 4, isBoundary: true }, { batterRuns: 6, isBoundary: true }, { batterRuns: 5, isBoundary: true }, { batterRuns: 1, crossings: 2 }]) };
}
