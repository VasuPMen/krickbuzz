import { inningsTotal } from './match.js';

/** Converts between scoring events and stored rows, and derives the statistics tables. Pure: no database access. */

const EVENT_FIELDS = [
  'kind', 'batterId', 'nonStrikerId', 'bowlerId', 'batterRuns', 'extraType', 'extraRuns', 'noBallRunsType', 'isBoundary',
  'crossings', 'bowlerReplaced', 'penaltyToBowling', 'dismissalType', 'dismissedPlayerId', 'fielderId',
];

/** The scoring content of a stored row or a normalized event, without its identity or position. */
export const eventContent = (source) => Object.fromEntries(EVENT_FIELDS.map((field) => [field, source[field] ?? null]));

export const sameEvent = (a, b) => EVENT_FIELDS.every((field) => (a[field] ?? null) === (b[field] ?? null));

export const isLegalBall = (event) => event.kind === 'BALL' && event.extraType !== 'WIDE' && event.extraType !== 'NO_BALL';

function dismissalText(batter, nameOf) {
  if (!batter.dismissal) return null;
  const { type, bowlerId, fielderId } = batter.dismissal;
  const fielder = fielderId ? nameOf(fielderId) : null;
  switch (type) {
    case 'BOWLED': return `b ${nameOf(bowlerId)}`;
    case 'CAUGHT': return fielderId === bowlerId ? `c & b ${nameOf(bowlerId)}` : `c ${fielder ?? 'sub'} b ${nameOf(bowlerId)}`;
    case 'LBW': return `lbw b ${nameOf(bowlerId)}`;
    case 'STUMPED': return `st ${fielder ?? 'sub'} b ${nameOf(bowlerId)}`;
    case 'HIT_WICKET': return `hit wicket b ${nameOf(bowlerId)}`;
    case 'RUN_OUT': return fielder ? `run out (${fielder})` : 'run out';
    case 'HIT_BALL_TWICE': return 'hit the ball twice';
    case 'OBSTRUCTING_FIELD': return 'obstructing the field';
    case 'TIMED_OUT': return 'timed out';
    case 'RETIRED_OUT': return 'retired out';
    default: return 'retired not out';
  }
}

/** Every statistics row for one innings, exactly as stored. Rebuilt only from the replayed history. */
export function deriveTables(entry, inningsId, nameOf) {
  const { state } = entry;
  const extras = { ...state.extras, penalties: state.extras.penalties + entry.latePenaltyRuns };
  return {
    scorecard: {
      inningsId, totalRuns: inningsTotal(entry), wickets: state.wickets, legalBalls: state.legalBalls,
      extras: Object.values(extras).reduce((sum, runs) => sum + runs, 0), ...extras,
    },
    batters: Object.entries(state.batters).map(([playerId, b]) => ({
      inningsId, playerId, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, battingOrder: b.order,
      isOut: b.status === 'OUT', dismissalText: dismissalText(b, nameOf),
    })),
    bowlers: Object.entries(state.bowlers).map(([playerId, b]) => ({
      inningsId, playerId, legalBalls: b.legalBalls, runsConceded: b.runsConceded, wickets: b.wickets,
      maidens: b.maidens, wides: b.wides, noBalls: b.noBalls,
    })),
    fallOfWickets: state.fallOfWickets.map((w) => ({
      inningsId, wicketNumber: w.wicketNumber, deliveryId: w.eventId, playerId: w.playerId, runs: w.runs, overText: w.overText,
    })),
    partnerships: state.partnerships.map((p) => ({ inningsId, ...p })),
  };
}

