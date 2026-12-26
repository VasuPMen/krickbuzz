import { canBat } from './engine.js';
import { describeInnings, effectiveHistory } from './match.js';
import { deriveTables, eventContent } from './records.js';
import { BALLS_PER_OVER, DISMISSALS, oversText, runsBeyondPenalty } from './rules.js';

/**
 * Turns a rebuilt innings into what a scoring screen shows: the scorecard, recent overs, commentary, and the choices the
 * rules allow next. Pure. The screen shows these and never works out a score or a rule itself.
 */

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Short symbol for one event, as in an over summary: 1, 4, W, 2wd, 5nb, 1lb. */
export function eventLabel(event) {
  if (event.extraType === 'PENALTY') return `${event.extraRuns}p`;
  const runs = event.batterRuns + event.extraRuns;
  const suffix = { WIDE: 'wd', NO_BALL: 'nb', BYE: 'b', LEG_BYE: 'lb' }[event.extraType] ?? '';
  const text = runs > 0 ? `${runs}${suffix}` : '•';
  if (!event.dismissalType) return text;
  if (event.dismissalType === 'RETIRED_NOT_OUT') return 'ret';
  return runs > 0 ? `W+${text}` : 'W';
}

const HOW_OUT = {
  BOWLED: 'bowled', CAUGHT: 'caught', LBW: 'lbw', STUMPED: 'stumped', HIT_WICKET: 'hit wicket', HIT_BALL_TWICE: 'hit the ball twice',
  RUN_OUT: 'run out', OBSTRUCTING_FIELD: 'obstructing the field', TIMED_OUT: 'timed out', RETIRED_OUT: 'retired out',
};

/** One sentence of commentary, made only from the recorded facts. */
export function commentary(event, nameOf) {
  if (event.extraType === 'PENALTY') return `${plural(event.extraRuns, 'penalty run')} to the ${event.penaltyToBowling ? 'bowling' : 'batting'} side`;
  const parts = [];
  const runs = runsBeyondPenalty(event);
  const boundary = event.isBoundary ? ' to the boundary' : '';
  if (event.kind === 'BALL') {
    if (event.extraType === 'WIDE') parts.push(runs > 0 ? `wide, ${plural(runs, 'more run')}${boundary}` : 'wide');
    if (event.extraType === 'NO_BALL') parts.push('no-ball');
    if (event.extraType === 'BYE' || event.noBallRunsType === 'BYE') parts.push(`${plural(runs, 'bye')}${boundary}`);
    if (event.extraType === 'LEG_BYE' || event.noBallRunsType === 'LEG_BYE') parts.push(`${plural(runs, 'leg bye')}${boundary}`);
    if (event.batterRuns > 0) {
      const big = event.isBoundary ? { 4: 'FOUR', 6: 'SIX' }[event.batterRuns] : null;
      parts.push(big ?? `${plural(event.batterRuns, 'run')}${boundary}`);
    }
    if (parts.length === 0 && !event.dismissalType) parts.push('no run');
  }
  if (event.dismissalType) {
    const name = nameOf(event.dismissedPlayerId);
    const by = event.fielderId ? ` (${nameOf(event.fielderId)})` : '';
    parts.push(event.dismissalType === 'RETIRED_NOT_OUT' ? `${name} retires not out` : `OUT! ${name} ${HOW_OUT[event.dismissalType]}${by}`);
  }
  const lead = event.kind === 'BALL' ? `${nameOf(event.bowlerId)} to ${nameOf(event.batterId)}: ` : '';
  return lead + parts.join(', ');
}

/** What a form needs to know about each dismissal: when it can happen, who can be out, and whether runs or a fielder count. */
export const DISMISSAL_DETAILS = Object.freeze(Object.fromEntries(Object.entries(DISMISSALS)
  .map(([type, d]) => [type, { kind: d.kind, on: d.on, who: d.who, runs: d.runs, fielder: Boolean(d.fielder) }])));

const per = (value, count, unit) => (count === 0 ? null : Math.round((value * unit * 100) / count) / 100);

/** The dismissals the rules allow for each kind of delivery right now. */
export function allowedDismissals(state) {
  const names = Object.entries(DISMISSALS);
  const onBall = (delivery) => names.filter(([, d]) => d.kind.includes('BALL') && d.on.includes(delivery)
    && (!state.freeHit || d.on.includes('NO_BALL'))).map(([type]) => type);
  return {
    LEGAL: onBall('LEGAL'), WIDE: onBall('WIDE'), NO_BALL: onBall('NO_BALL'),
    NON_BALL: names.filter(([, d]) => d.kind.includes('NON_BALL')).map(([type]) => type),
  };
}

/** Who may bat and bowl next. `bowlers` are choices for a new over, or for replacing the current bowler. */
export function nextChoices(state) {
  if (state.status !== 'IN_PROGRESS') return null;
  const canBowl = (id) => !state.previousOverBowlers.includes(id) && !state.over.bowlers.includes(id)
    && (state.bowlers[id]?.oversStarted ?? 0) < state.rules.maxOversPerBowler;
  return {
    batters: state.battingXI.filter((id) => id !== state.striker && id !== state.nonStriker && canBat(state, id)),
    bowlers: state.bowlingXI.filter(canBowl),
    fielders: state.bowlingXI,
    newOver: state.over.bowlers.length === 0,
    dismissals: allowedDismissals(state),
  };
}

/** The public score of a match, as sent to everyone watching it. */
export function publicState(status, replayed, inningsIds, nameOf, result) {
  const innings = replayed.innings.map((entry, i) => {
    const summary = describeInnings(entry);
    const batter = (id) => id && { id, name: nameOf(id), runs: entry.state.batters[id].runs, balls: entry.state.batters[id].balls };
    const { currentBowlerId: id } = summary;
    const figures = id && entry.state.bowlers[id];
    return {
      inningsId: inningsIds[i], number: i + 1, ...summary, striker: batter(summary.strikerId), nonStriker: batter(summary.nonStrikerId),
      bowler: id && { id, name: nameOf(id), overs: oversText(figures.legalBalls), runs: figures.runsConceded, wickets: figures.wickets },
    };
  });
  return { status, innings, result };
}

/** The scorecard and overs of one innings. `rows` is its stored history. */
export function inningsView(entry, innings, rows, nameOf) {
  const { inningsId, ...summary } = { inningsId: innings.id, ...describeInnings(entry) };
  const tables = deriveTables(entry, innings.id, nameOf);
  const named = ({ inningsId: _, playerId, ...row }) => ({ playerId, name: nameOf(playerId), ...row });
  const overs = new Map();
  for (const row of effectiveHistory(rows)) {
    const { overNumber } = entry.positions.get(row.id);
    if (!overs.has(overNumber)) overs.set(overNumber, { overNumber: overNumber + 1, runs: 0, balls: [] });
    const over = overs.get(overNumber);
    if (row.kind === 'BALL') over.bowler = nameOf(row.bowlerId);
    over.runs += row.penaltyToBowling ? 0 : row.batterRuns + row.extraRuns;
    over.balls.push({ id: row.id, label: eventLabel(row) });
  }
  return {
    inningsId, number: innings.number, version: innings.version, lastSequence: innings.lastSequence, status: innings.status, ...summary,
    batters: tables.batters.sort((a, b) => a.battingOrder - b.battingOrder)
      .map((b) => ({ ...named(b), strikeRate: per(b.runs, b.balls, 100) })),
    bowlers: tables.bowlers.map((b) => ({ ...named(b), overs: oversText(b.legalBalls), economy: per(b.runsConceded, b.legalBalls, BALLS_PER_OVER) })),
    fallOfWickets: tables.fallOfWickets.map(({ deliveryId: _, ...row }) => named(row)),
    partnerships: tables.partnerships.map((p) => ({
      wicketNumber: p.wicketNumber, runs: p.runs, balls: p.balls, batters: [nameOf(p.batter1Id), nameOf(p.batter2Id)],
    })),
    overSummaries: [...overs.values()],
  };
}

/** Commentary for the public, newest first in playing order. A corrected ball appears once, as it now stands. */
export function publicCommentary(entry, rows, nameOf) {
  return effectiveHistory(rows).map((row) => {
    const { overNumber, ballInOver } = entry.positions.get(row.id);
    return { id: row.id, over: row.kind === 'BALL' ? `${overNumber}.${ballInOver}` : null, label: eventLabel(row), text: commentary(row, nameOf) };
  }).reverse();
}

/** Every stored row, newest first, with what became of it. Rows that were corrected stay visible. */
export function historyView(entry, rows, nameOf, reasons) {
  const correctedBy = new Map(rows.filter((r) => r.correctsDeliveryId).map((r) => [r.correctsDeliveryId, r]));
  return [...rows].sort((a, b) => b.sequence - a.sequence).map((row) => {
    const newer = correctedBy.get(row.id);
    const position = entry.positions.get(row.id);
    const reversal = row.correctionType === 'REVERSAL';
    return {
      id: row.id,
      sequence: row.sequence,
      over: row.kind === 'BALL' ? `${position?.overNumber ?? row.overNumber}.${position?.ballInOver ?? row.ballInOver}` : null,
      label: eventLabel(row),
      text: commentary(row, nameOf),
      status: newer ? 'CORRECTED' : reversal ? 'REVERSAL' : 'CURRENT',
      correctionType: row.correctionType,
      correctsSequence: row.correctsDeliveryId ? rows.find((r) => r.id === row.correctsDeliveryId).sequence : null,
      reason: row.correctsDeliveryId ? reasons.get(row.correctsDeliveryId) ?? null : null,
      createdAt: row.createdAt,
      event: eventContent(row),
    };
  });
}
