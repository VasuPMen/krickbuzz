import { advance, closeForNoBatter, createInnings, needsBatter, nextPosition } from './engine.js';
import { BALLS_PER_OVER, ScoringError, normalizeEvent, oversText } from './rules.js';

/**
 * The events that count, in playing order. History rows are never changed: a correction is a later row that points at
 * the row it corrects. Each original keeps its place, with the newest correction's content. A reversed event is left out.
 */
export function effectiveHistory(rows) {
  const ordered = [...rows].sort((a, b) => a.sequence - b.sequence);
  const correctionOf = new Map(ordered.filter((r) => r.correctsDeliveryId).map((r) => [r.correctsDeliveryId, r]));
  const result = [];
  for (const original of ordered) {
    if (original.correctsDeliveryId) continue;
    let current = original;
    while (correctionOf.has(current.id)) current = correctionOf.get(current.id);
    if (current.correctionType !== 'REVERSAL') result.push(current);
  }
  return result;
}

/**
 * Rebuilds one innings from its history. `positions` maps each counted row to its over and ball.
 * A row that no longer fits the rules throws a ScoringError naming that row.
 */
export function replayInnings(config, rows, { closed = false } = {}) {
  const state = createInnings(config);
  const positions = new Map();
  for (const row of effectiveHistory(rows)) {
    positions.set(row.id, nextPosition(state));
    try {
      advance(state, normalizeEvent(row), row.id);
    } catch (error) {
      if (error instanceof ScoringError) error.at = { deliveryId: row.id, sequence: row.sequence };
      throw error;
    }
  }
  // A closed innings that a correction has brought back to life is left in progress for the caller to reopen.
  if (closed && state.status === 'IN_PROGRESS' && needsBatter(state)) closeForNoBatter(state);
  return { state, positions };
}

/**
 * Rebuilds the whole match. `first` and `second` are { teamId, xi } in batting order. `innings` holds one or two
 * { rows, closed }. Penalty runs won while bowling go to that side's own innings: the one just finished, or the next.
 */
export function replayMatch({ rules, first, second, innings }) {
  const played = [];
  const [one, two] = innings;
  if (!one) return { innings: played, result: null };
  played.push({ teamId: first.teamId, latePenaltyRuns: 0, ...replayInnings({ rules, battingXI: first.xi, bowlingXI: second.xi }, one.rows, one) });
  if (!two) return { innings: played, result: null };

  const { state } = played[0];
  if (state.status !== 'COMPLETED') {
    throw new ScoringError('PREVIOUS_INNINGS_INCOMPLETE', 'The first innings must be complete before the second');
  }
  played.push({
    teamId: second.teamId, latePenaltyRuns: 0,
    ...replayInnings({
      rules, battingXI: second.xi, bowlingXI: first.xi, target: state.total + 1, openingPenaltyRuns: state.penaltiesToOpponent,
    }, two.rows, two),
  });
  played[0].latePenaltyRuns = played[1].state.penaltiesToOpponent;
  return { innings: played, result: matchResult(played) };
}

/** An innings total including penalty runs won while bowling in the other innings. */
export const inningsTotal = (entry) => entry.state.total + entry.latePenaltyRuns;

/** The result the score itself decides, or null while it is undecided. Nobody chooses a winner. */
export function matchResult([one, two]) {
  if (!one || !two || two.state.status !== 'COMPLETED') return null;
  const difference = inningsTotal(one) - inningsTotal(two);
  if (difference === 0) return { type: 'TIE', winnerTeamId: null, margin: null, byPenaltyRuns: false };
  if (difference > 0) return { type: 'WIN_BY_RUNS', winnerTeamId: one.teamId, margin: difference, byPenaltyRuns: false };
  const { state } = two;
  return {
    type: 'WIN_BY_WICKETS', winnerTeamId: two.teamId,
    margin: state.battingXI.length - 1 - state.wickets, byPenaltyRuns: state.wonByPenaltyRuns,
  };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

export function resultText(result, teamName) {
  if (result.type === 'TIE') return 'Match tied';
  if (result.type === 'NO_RESULT') return 'No result';
  if (result.type === 'ABANDONED') return 'Match abandoned without a ball bowled';
  if (result.byPenaltyRuns) return `${teamName} won by penalty runs`;
  return `${teamName} won by ${plural(result.margin, result.type === 'WIN_BY_RUNS' ? 'run' : 'wicket')}`;
}

const rate = (runs, balls) => (balls === 0 ? null : Math.round((runs * BALLS_PER_OVER * 100) / balls) / 100);

/** What an operator or a scorecard needs to know about an innings right now. */
export function describeInnings(entry) {
  const { state } = entry;
  const total = inningsTotal(entry);
  const ballsRemaining = state.rules.maxOvers * BALLS_PER_OVER - state.legalBalls;
  const inProgress = state.status === 'IN_PROGRESS';
  const chasing = state.target !== null && inProgress;
  return {
    battingTeamId: entry.teamId,
    total,
    wickets: state.wickets,
    legalBalls: state.legalBalls,
    overs: oversText(state.legalBalls),
    extras: { ...state.extras, penalties: state.extras.penalties + entry.latePenaltyRuns },
    runRate: rate(total, state.legalBalls),
    target: state.target,
    runsNeeded: chasing ? state.target - state.total : null,
    ballsRemaining,
    requiredRunRate: chasing ? rate(state.target - state.total, ballsRemaining) : null,
    complete: !inProgress,
    endReason: state.endReason,
    strikerId: inProgress ? state.striker : null,
    nonStrikerId: inProgress ? state.nonStriker : null,
    needsBatter: inProgress && needsBatter(state),
    freeHit: inProgress && state.freeHit,
    currentBowlerId: state.over.bowlers.at(-1) ?? null,
    previousOverBowlerIds: [...state.previousOverBowlers],
  };
}
