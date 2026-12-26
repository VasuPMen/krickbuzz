/**
 * Fixed cricket rules used by the scoring engine. Pure data and small pure functions: no database, clock,
 * randomness or network, so the same history always gives the same score.
 */

/** A scoring event that breaks a rule. `code` is stable; services turn it into an HTTP error. */
export class ScoringError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'ScoringError';
    this.code = code;
    this.details = details;
  }
}

export const BALLS_PER_OVER = 6;
export const PENALTY_RUNS = 5;

/** Full-length innings only. Reduced overs and revised targets (DLS) are not supported. */
export const FORMAT_RULES = Object.freeze({
  T20I: Object.freeze({ maxOvers: 20, maxOversPerBowler: 4 }),
  ODI: Object.freeze({ maxOvers: 50, maxOversPerBowler: 10 }),
});

export const EXTRA_TYPES = Object.freeze(['NONE', 'WIDE', 'NO_BALL', 'BYE', 'LEG_BYE', 'PENALTY']);

/**
 * What each dismissal means.
 * - kind: whether it happens on a ball, between balls, or either.
 * - bowler: the bowler is credited with the wicket.
 * - who: which batter can be out this way.
 * - on: which deliveries allow it (NO_BALL also covers a free hit, whatever that delivery is called).
 * - runs: completed runs can still count. Otherwise only a wide or no-ball penalty can.
 * - wicket: counts towards the side being all out.
 */
const legal = ['LEGAL'];
export const DISMISSALS = Object.freeze({
  BOWLED: { kind: ['BALL'], bowler: true, who: 'striker', on: legal, runs: false, wicket: true },
  CAUGHT: { kind: ['BALL'], bowler: true, who: 'striker', on: legal, runs: false, wicket: true, fielder: true },
  LBW: { kind: ['BALL'], bowler: true, who: 'striker', on: legal, runs: false, wicket: true },
  STUMPED: { kind: ['BALL'], bowler: true, who: 'striker', on: ['LEGAL', 'WIDE'], runs: false, wicket: true, fielder: true },
  HIT_WICKET: { kind: ['BALL'], bowler: true, who: 'striker', on: ['LEGAL', 'WIDE'], runs: false, wicket: true },
  HIT_BALL_TWICE: { kind: ['BALL'], bowler: false, who: 'striker', on: ['LEGAL', 'NO_BALL'], runs: false, wicket: true },
  RUN_OUT: { kind: ['BALL', 'NON_BALL'], bowler: false, who: 'either', on: ['LEGAL', 'WIDE', 'NO_BALL'], runs: true, wicket: true, fielder: true },
  OBSTRUCTING_FIELD: { kind: ['BALL'], bowler: false, who: 'either', on: ['LEGAL', 'WIDE', 'NO_BALL'], runs: true, wicket: true },
  TIMED_OUT: { kind: ['NON_BALL'], bowler: false, who: 'incoming', on: [], runs: false, wicket: true },
  RETIRED_OUT: { kind: ['NON_BALL'], bowler: false, who: 'either', on: [], runs: false, wicket: true },
  RETIRED_NOT_OUT: { kind: ['NON_BALL'], bowler: false, who: 'either', on: [], runs: false, wicket: false },
});

const fail = (code, message, details) => { throw new ScoringError(code, message, details); };
const whole = (value, name, max) => {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    fail('INVALID_EVENT', `${name} must be a whole number from 0 to ${max}`, { field: name });
  }
};

/** Runs the batters ran or that reached the boundary, leaving out the one-run wide or no-ball penalty. */
export function runsBeyondPenalty(event) {
  const penalty = event.extraType === 'WIDE' || event.extraType === 'NO_BALL' ? 1 : 0;
  return event.batterRuns + event.extraRuns - penalty;
}

/** Runs that needed the batters to run. A boundary four or six needs none; overthrows to the boundary keep the rest. */
function defaultCrossings(event) {
  const runs = runsBeyondPenalty(event);
  if (!event.isBoundary) return runs;
  return runs === 6 ? 0 : Math.max(0, runs - 4);
}

/**
 * Checks one event on its own, without match state, and fills in defaults. Returns a new, complete event with a
 * fixed set of fields, so two events can be compared field by field.
 */
export function normalizeEvent(input) {
  const event = {
    kind: input.kind ?? 'BALL',
    batterId: input.batterId,
    nonStrikerId: input.nonStrikerId,
    bowlerId: input.bowlerId,
    batterRuns: input.batterRuns ?? 0,
    extraType: input.extraType ?? 'NONE',
    extraRuns: input.extraRuns ?? 0,
    noBallRunsType: input.noBallRunsType ?? null,
    isBoundary: input.isBoundary ?? false,
    crossings: input.crossings ?? null,
    bowlerReplaced: input.bowlerReplaced ?? false,
    penaltyToBowling: input.penaltyToBowling ?? false,
    dismissalType: input.dismissalType ?? null,
    dismissedPlayerId: input.dismissedPlayerId ?? null,
    fielderId: input.fielderId ?? null,
  };
  for (const field of ['batterId', 'nonStrikerId', 'bowlerId']) {
    if (typeof event[field] !== 'string' || !event[field]) fail('INVALID_EVENT', `${field} is required`, { field });
  }
  if (event.batterId === event.nonStrikerId) fail('INVALID_EVENT', 'The striker and non-striker must be different players');
  if (event.kind !== 'BALL' && event.kind !== 'NON_BALL') fail('INVALID_EVENT', 'kind must be BALL or NON_BALL');
  if (!EXTRA_TYPES.includes(event.extraType)) fail('INVALID_EVENT', 'Unknown extra type');
  whole(event.batterRuns, 'batterRuns', 10);
  whole(event.extraRuns, 'extraRuns', 11);
  if (event.crossings !== null) whole(event.crossings, 'crossings', 12);
  if ((event.dismissalType === null) !== (event.dismissedPlayerId === null)) {
    fail('INVALID_DISMISSAL', 'A dismissal needs both its type and the dismissed player');
  }
  if (event.dismissalType !== null && !Object.hasOwn(DISMISSALS, event.dismissalType)) {
    fail('INVALID_DISMISSAL', 'Name the exact type of dismissal');
  }
  if (event.dismissalType === null && event.fielderId !== null) fail('INVALID_DISMISSAL', 'A fielder can be named only for a dismissal');

  if (event.kind === 'NON_BALL') checkNonBall(event); else checkBall(event);
  return event;
}

function checkNonBall(event) {
  if (event.batterRuns !== 0 || event.isBoundary || event.bowlerReplaced || event.noBallRunsType !== null || (event.crossings ?? 0) !== 0) {
    fail('INVALID_EVENT', 'No runs, boundary or bowler change can be scored without a ball being bowled');
  }
  event.crossings = 0;
  if (event.extraType === 'PENALTY') {
    if (event.extraRuns !== PENALTY_RUNS) fail('INVALID_EXTRAS', `Penalty runs are awarded ${PENALTY_RUNS} at a time`);
    if (event.dismissalType !== null) fail('INVALID_EVENT', 'Record penalty runs and a dismissal as separate events');
    return;
  }
  if (event.extraType !== 'NONE' || event.extraRuns !== 0 || event.penaltyToBowling) {
    fail('INVALID_EXTRAS', 'Only penalty runs can be scored without a ball being bowled');
  }
  if (event.dismissalType === null) fail('INVALID_EVENT', 'An event between balls must be penalty runs or a batter leaving');
  if (!DISMISSALS[event.dismissalType].kind.includes('NON_BALL')) {
    fail('DISMISSAL_NOT_ALLOWED', `${event.dismissalType} needs a ball to be bowled`);
  }
  if (event.dismissalType === 'RUN_OUT') {
    if (event.dismissedPlayerId !== event.nonStrikerId) {
      fail('DISMISSAL_NOT_ALLOWED', 'Only the non-striker can be run out before the ball is bowled');
    }
  } else if (event.fielderId !== null) fail('INVALID_DISMISSAL', 'No fielder is credited with this dismissal');
}

function checkBall(event) {
  const { extraType, extraRuns, batterRuns } = event;
  if (extraType === 'PENALTY') fail('INVALID_EXTRAS', 'Record penalty runs as a separate NON_BALL event');
  if (event.penaltyToBowling) fail('INVALID_EXTRAS', 'penaltyToBowling applies only to penalty runs');
  if (extraType === 'NONE' && extraRuns !== 0) fail('INVALID_EXTRAS', 'Extra runs need an extra type');
  if (extraType !== 'NONE' && extraRuns < 1) fail('INVALID_EXTRAS', `${extraType} is worth at least one run`);
  if (batterRuns !== 0 && extraType !== 'NONE' && extraType !== 'NO_BALL') {
    fail('INVALID_EXTRAS', `The batter cannot score runs on a ${extraType}`);
  }
  if (extraType === 'NO_BALL' && extraRuns > 1) {
    if (batterRuns !== 0) fail('INVALID_EXTRAS', 'Runs off a no-ball are either off the bat or byes, not both');
    if (event.noBallRunsType !== 'BYE' && event.noBallRunsType !== 'LEG_BYE') {
      fail('INVALID_EXTRAS', 'Say whether the extra runs off the no-ball were byes or leg byes');
    }
  } else if (event.noBallRunsType !== null) fail('INVALID_EXTRAS', 'noBallRunsType applies only to a no-ball with further extras');

  const runs = runsBeyondPenalty(event);
  if (event.isBoundary && runs < 4) fail('INVALID_EVENT', 'A boundary is worth at least four runs');

  if (event.dismissalType === null) {
    event.crossings ??= defaultCrossings(event);
    return;
  }
  const rule = DISMISSALS[event.dismissalType];
  if (!rule.kind.includes('BALL')) fail('DISMISSAL_NOT_ALLOWED', `${event.dismissalType} happens between balls: record it as NON_BALL`);
  const delivery = extraType === 'WIDE' || extraType === 'NO_BALL' ? extraType : 'LEGAL';
  if (!rule.on.includes(delivery)) fail('DISMISSAL_NOT_ALLOWED', `A batter cannot be out ${event.dismissalType} on a ${delivery}`);
  if (rule.who === 'striker' && event.dismissedPlayerId !== event.batterId) {
    fail('DISMISSAL_NOT_ALLOWED', `Only the striker can be out ${event.dismissalType}`);
  }
  if (event.fielderId !== null && !rule.fielder) fail('INVALID_DISMISSAL', 'No fielder is credited with this dismissal');
  if (event.dismissalType === 'STUMPED' && event.fielderId === event.bowlerId) {
    fail('INVALID_DISMISSAL', 'A stumping is made by the wicket-keeper, not the bowler');
  }
  if (event.isBoundary) fail('DISMISSAL_NOT_ALLOWED', 'The ball is dead at the boundary, so no batter can be out');
  if (rule.runs) {
    if (event.crossings === null) {
      fail('CROSSINGS_REQUIRED', 'Say how many times the batters crossed: it decides which end the new batter takes');
    }
    if (event.crossings < runs) fail('INVALID_EVENT', 'The batters crossed at least once for every completed run');
    return;
  }
  if (runs !== 0) fail('INVALID_EVENT', `No runs can be completed when a batter is out ${event.dismissalType}`);
  if ((event.crossings ?? 0) !== 0) {
    fail('INVALID_EVENT', `Crossing does not matter for ${event.dismissalType}: the new batter takes the striker's end`);
  }
  event.crossings = 0;
}

/** Overs as shown on a scorecard: 27 legal balls is "4.3". */
export const oversText = (legalBalls) => `${Math.floor(legalBalls / BALLS_PER_OVER)}.${legalBalls % BALLS_PER_OVER}`;
