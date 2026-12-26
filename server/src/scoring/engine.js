import { BALLS_PER_OVER, DISMISSALS, ScoringError, normalizeEvent, oversText } from './rules.js';

/**
 * The official scoring engine for one innings. Pure and deterministic: state in, event in, new state out.
 * `applyEvent` never changes the state it is given, and a refused event throws and leaves no trace.
 *
 * Positions: `striker` and `nonStriker` are the two ends of the pitch as they stand for the next ball. A null end is
 * waiting for a new batter, whose identity comes with the next event.
 */

const fail = (code, message, details) => { throw new ScoringError(code, message, details); };

export function createInnings({ rules, battingXI, bowlingXI, target = null, openingPenaltyRuns = 0 }) {
  if (new Set([...battingXI, ...bowlingXI]).size !== battingXI.length + bowlingXI.length || battingXI.length < 2) {
    fail('INVALID_TEAMS', 'Each player can appear once, for one side');
  }
  const state = {
    rules: { maxOvers: rules.maxOvers, maxOversPerBowler: rules.maxOversPerBowler },
    battingXI: [...battingXI],
    bowlingXI: [...bowlingXI],
    target,
    total: openingPenaltyRuns,
    wickets: 0,
    legalBalls: 0,
    extras: { byes: 0, legByes: 0, wides: 0, noBalls: 0, penalties: openingPenaltyRuns },
    striker: null,
    nonStriker: null,
    freeHit: false,
    over: newOver(0),
    previousOverBowlers: [],
    batters: {},
    bowlers: {},
    fallOfWickets: [],
    partnerships: [],
    penaltiesToOpponent: 0,
    status: 'IN_PROGRESS',
    endReason: null,
    wonByPenaltyRuns: false,
  };
  finishIfDone(state);
  return state;
}

const newOver = (number) => ({ number, legalBalls: 0, runsConceded: 0, bowlers: [] });

/** True when a batter has left and the next event must bring a new one. */
export const needsBatter = (state) => state.partnerships.length > 0 && (state.striker === null || state.nonStriker === null);

/** Yet to bat, or retired not out and able to come back. */
export const canBat = (state, playerId) => state.battingXI.includes(playerId)
  && (!Object.hasOwn(state.batters, playerId) || state.batters[playerId].status === 'RETIRED_NOT_OUT');

/** Applies one event and returns the new state. `id` labels the event in the fall of wickets. */
export function applyEvent(state, input, id = null) {
  const next = structuredClone(state);
  advance(next, normalizeEvent(input), id);
  return next;
}

/** Where the next ball sits: overs count from 0, and a wide or no-ball shares its number with the ball bowled again. */
export const nextPosition = (state) => ({ overNumber: state.over.number, ballInOver: state.over.legalBalls + 1 });

/** Changes `state` in place. Used by applyEvent on a copy, and by replay on a state nobody else holds. */
export function advance(state, event, id) {
  if (!state.battingXI.includes(event.batterId) || !state.battingXI.includes(event.nonStrikerId)) {
    fail('PLAYER_NOT_IN_XI', 'Both batters must be in the batting side\'s playing XI');
  }
  if (!state.bowlingXI.includes(event.bowlerId)) fail('PLAYER_NOT_IN_XI', 'The bowler must be in the bowling side\'s playing XI');
  if (event.fielderId !== null && !state.bowlingXI.includes(event.fielderId)) {
    fail('PLAYER_NOT_IN_XI', 'The fielder must be in the bowling side\'s playing XI. Leave it empty for a substitute');
  }
  if (event.extraType === 'PENALTY') return awardPenalty(state, event);
  if (state.status !== 'IN_PROGRESS') fail('INNINGS_COMPLETE', 'The innings is complete');

  const incoming = seatBatters(state, event);
  if (event.kind === 'BALL') bowl(state, event);
  if (event.dismissalType !== null) dismiss(state, event, id, incoming);
  if (event.kind === 'BALL' && state.over.legalBalls === BALLS_PER_OVER) endOver(state);
  finishIfDone(state);
  return state;
}

/** Penalty runs are extras for one side. They use no ball and do not move the batters. */
function awardPenalty(state, event) {
  // A penalty from the last ball still counts after an innings has run its course, but not once the match is won.
  const afterEnd = state.status === 'COMPLETED';
  if (afterEnd && state.endReason === 'TARGET_REACHED') fail('INNINGS_COMPLETE', 'The innings is complete');
  if (event.penaltyToBowling) {
    state.penaltiesToOpponent += event.extraRuns;
    if (state.target !== null) state.target += event.extraRuns;
    return;
  }
  state.total += event.extraRuns;
  state.extras.penalties += event.extraRuns;
  const partnership = state.partnerships.at(-1);
  if (partnership && !needsBatter(state)) partnership.runs += event.extraRuns;
  if (state.target !== null && state.total >= state.target) {
    state.wonByPenaltyRuns = afterEnd;
    end(state, 'TARGET_REACHED');
  }
}

/** Checks who is at each end, brings in new batters, and starts a partnership when the pair changes. */
function seatBatters(state, event) {
  const expected = { striker: event.batterId, nonStriker: event.nonStrikerId };
  const incoming = [];
  for (const [end_, playerId] of Object.entries(expected)) {
    if (state[end_] !== null && state[end_] !== playerId) {
      fail('WRONG_BATTER', 'The batters do not match who should be at each end', {
        expectedStriker: state.striker, expectedNonStriker: state.nonStriker,
      });
    }
  }
  for (const [end_, playerId] of Object.entries(expected)) {
    if (state[end_] !== null) continue;
    if (!canBat(state, playerId)) fail('BATTER_NOT_AVAILABLE', 'This player is already out or at the crease');
    if (Object.hasOwn(state.batters, playerId)) {
      state.batters[playerId].status = 'NOT_OUT';
      state.batters[playerId].dismissal = null;
    } else {
      state.batters[playerId] = {
        runs: 0, balls: 0, fours: 0, sixes: 0, status: 'NOT_OUT', dismissal: null, order: Object.keys(state.batters).length + 1,
      };
    }
    state[end_] = playerId;
    incoming.push(playerId);
  }
  if (incoming.length > 0) {
    state.partnerships.push({
      ordinal: state.partnerships.length + 1, wicketNumber: state.wickets + 1,
      batter1Id: event.batterId, batter2Id: event.nonStrikerId, runs: 0, balls: 0,
    });
  }
  return incoming;
}

function takeBowler(state, event) {
  const { over } = state;
  const current = over.bowlers.at(-1);
  const starting = current === undefined;
  if (event.bowlerReplaced && (starting || current === event.bowlerId)) {
    fail('INVALID_BOWLER', 'bowlerReplaced means a different bowler is finishing this over');
  }
  if (!starting && current === event.bowlerId) return;
  if (!starting && !event.bowlerReplaced) {
    fail('INVALID_BOWLER', 'The over must be finished by the same bowler. Set bowlerReplaced if they cannot continue');
  }
  if (over.bowlers.includes(event.bowlerId)) fail('INVALID_BOWLER', 'A bowler who left this over cannot return to it');
  if (state.previousOverBowlers.includes(event.bowlerId)) {
    fail('CONSECUTIVE_OVERS', 'A bowler cannot bowl in two overs in a row');
  }
  state.bowlers[event.bowlerId] ??= {
    legalBalls: 0, runsConceded: 0, wickets: 0, maidens: 0, wides: 0, noBalls: 0, oversStarted: 0, order: Object.keys(state.bowlers).length + 1,
  };
  // Part of an over counts as a whole over towards a bowler's limit.
  if (state.bowlers[event.bowlerId].oversStarted >= state.rules.maxOversPerBowler) {
    fail('BOWLER_LIMIT_REACHED', `A bowler can bowl at most ${state.rules.maxOversPerBowler} overs`);
  }
  state.bowlers[event.bowlerId].oversStarted += 1;
  over.bowlers.push(event.bowlerId);
}

function checkWinningRuns(state, event) {
  const needed = state.target - state.total;
  const runs = event.batterRuns + event.extraRuns;
  // The wide or no-ball penalty counts at once, so when one run is needed nothing after it can count.
  const wonByPenaltyRun = needed === 1 && (event.extraType === 'WIDE' || event.extraType === 'NO_BALL');
  if (wonByPenaltyRun ? runs > 1 : runs > needed && !event.isBoundary) {
    fail('RUNS_BEYOND_TARGET', 'The match ends when the winning run is scored. Later runs do not count', { needed });
  }
  if (runs >= needed && event.dismissalType !== null) {
    fail('WICKET_AFTER_WIN', 'The match was already won, so no batter can be out');
  }
}

function bowl(state, event) {
  const { extraType, extraRuns, batterRuns } = event;
  if (state.freeHit && event.dismissalType !== null && !DISMISSALS[event.dismissalType].on.includes('NO_BALL')) {
    fail('DISMISSAL_NOT_ALLOWED', `A batter cannot be out ${event.dismissalType} on a free hit`);
  }
  if (state.target !== null) checkWinningRuns(state, event);
  takeBowler(state, event);

  const batter = state.batters[event.batterId];
  const bowler = state.bowlers[event.bowlerId];
  const partnership = state.partnerships.at(-1);
  const isLegal = extraType !== 'WIDE' && extraType !== 'NO_BALL';

  state.total += batterRuns + extraRuns;
  partnership.runs += batterRuns + extraRuns;
  batter.runs += batterRuns;
  if (event.isBoundary && batterRuns === 4) batter.fours += 1;
  if (event.isBoundary && batterRuns === 6) batter.sixes += 1;
  if (extraType !== 'WIDE') {
    batter.balls += 1;
    partnership.balls += 1;
  }

  // Byes and leg byes are never charged to the bowler, even off a no-ball.
  let conceded = batterRuns;
  if (extraType === 'WIDE') {
    state.extras.wides += extraRuns;
    bowler.wides += 1;
    conceded += extraRuns;
  } else if (extraType === 'NO_BALL') {
    state.extras.noBalls += 1;
    bowler.noBalls += 1;
    conceded += 1;
    if (event.noBallRunsType === 'BYE') state.extras.byes += extraRuns - 1;
    if (event.noBallRunsType === 'LEG_BYE') state.extras.legByes += extraRuns - 1;
  } else if (extraType === 'BYE') state.extras.byes += extraRuns;
  else if (extraType === 'LEG_BYE') state.extras.legByes += extraRuns;
  bowler.runsConceded += conceded;
  state.over.runsConceded += conceded;

  if (isLegal) {
    state.legalBalls += 1;
    state.over.legalBalls += 1;
    bowler.legalBalls += 1;
  }
  // Every no-ball gives a free hit. A free hit that is itself a wide or no-ball is carried over.
  state.freeHit = extraType === 'NO_BALL' || (extraType === 'WIDE' && state.freeHit);
  if (event.crossings % 2 === 1) swapEnds(state);
}

function dismiss(state, event, id, incoming) {
  const rule = DISMISSALS[event.dismissalType];
  const playerId = event.dismissedPlayerId;
  // After any crossing, the dismissed batter's end is the one left empty.
  const end_ = state.striker === playerId ? 'striker' : state.nonStriker === playerId ? 'nonStriker' : null;
  if (end_ === null) fail('DISMISSAL_NOT_ALLOWED', 'The dismissed player is not one of the two batters');
  if (rule.who === 'incoming' && !incoming.includes(playerId)) {
    fail('DISMISSAL_NOT_ALLOWED', 'Only a batter who was due to come in can be timed out');
  }
  state[end_] = null;
  const batter = state.batters[playerId];
  batter.status = rule.wicket ? 'OUT' : 'RETIRED_NOT_OUT';
  batter.dismissal = { type: event.dismissalType, bowlerId: rule.bowler ? event.bowlerId : null, fielderId: event.fielderId };
  if (!rule.wicket) return;
  state.wickets += 1;
  if (rule.bowler) state.bowlers[event.bowlerId].wickets += 1;
  state.fallOfWickets.push({
    wicketNumber: state.wickets, playerId, runs: state.total, overText: oversText(state.legalBalls), eventId: id,
  });
}

function swapEnds(state) {
  [state.striker, state.nonStriker] = [state.nonStriker, state.striker];
}

function endOver(state) {
  const { bowlers, runsConceded, number } = state.over;
  // A maiden belongs to one bowler who bowled all six balls. Byes and leg byes do not spoil it.
  if (runsConceded === 0 && bowlers.length === 1) state.bowlers[bowlers[0]].maidens += 1;
  state.previousOverBowlers = bowlers;
  state.over = newOver(number + 1);
  swapEnds(state);
}

function end(state, reason) {
  state.status = 'COMPLETED';
  state.endReason = reason;
}

function finishIfDone(state) {
  if (state.target !== null && state.total >= state.target) end(state, 'TARGET_REACHED');
  else if (state.wickets >= state.battingXI.length - 1) end(state, 'ALL_OUT');
  else if (state.legalBalls >= state.rules.maxOvers * BALLS_PER_OVER) end(state, 'OVERS_COMPLETE');
}

/** Ends an innings that cannot go on because no remaining player is able to bat. Changes `state` in place. */
export function closeForNoBatter(state) {
  if (state.status !== 'IN_PROGRESS' || !needsBatter(state)) {
    fail('INNINGS_NOT_COMPLETE', 'The innings can be closed early only when a batter has left and nobody can replace them');
  }
  end(state, 'NO_BATTER_AVAILABLE');
}
