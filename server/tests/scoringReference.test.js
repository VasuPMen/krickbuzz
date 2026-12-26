import { describe, it, expect } from 'vitest';
import { applyEvent } from '../src/scoring/engine.js';
import { replayInnings, replayMatch } from '../src/scoring/match.js';
import { FORMAT_RULES, normalizeEvent } from '../src/scoring/rules.js';
import { XI_A, XI_B, newInnings, randomEvent, seeded } from './helpers/scoring.js';

// Independent check of the scoring engine. `referenceScore` imports nothing from the engine and works differently: it
// stands the batters at two physical ends (the engine tracks striker and non-striker), and adds every figure up from the
// raw list of events (the engine keeps running totals). The two must agree on random matches.

function referenceScore(events) {
  const balls = events.filter((e) => e.kind === 'BALL');
  const legal = (e) => e.kind === 'BALL' && !['WIDE', 'NO_BALL'].includes(e.extraType);
  const sum = (list, f) => list.reduce((n, e) => n + f(e), 0);
  const forBatting = events.filter((e) => !e.penaltyToBowling);
  const charged = (e) => e.batterRuns + (e.extraType === 'WIDE' ? e.extraRuns : 0) + (e.extraType === 'NO_BALL' ? 1 : 0);
  const bowlersWicket = (e) => ['BOWLED', 'CAUGHT', 'LBW', 'STUMPED', 'HIT_WICKET'].includes(e.dismissalType);

  const batters = {};
  for (const id of new Set(events.filter((e) => e.extraType !== 'PENALTY').flatMap((e) => [e.batterId, e.nonStrikerId]))) {
    const faced = balls.filter((e) => e.batterId === id);
    batters[id] = {
      runs: sum(faced, (e) => e.batterRuns), balls: faced.filter((e) => e.extraType !== 'WIDE').length,
      fours: faced.filter((e) => e.isBoundary && e.batterRuns === 4).length, sixes: faced.filter((e) => e.isBoundary && e.batterRuns === 6).length,
      out: events.some((e) => e.dismissedPlayerId === id && e.dismissalType !== 'RETIRED_NOT_OUT'),
    };
  }
  // Cut the balls into overs after every sixth legal ball.
  const overs = [[]];
  for (const e of balls) {
    overs.at(-1).push(e);
    if (overs.at(-1).filter(legal).length === 6) overs.push([]);
  }
  const bowlers = {};
  for (const id of new Set(balls.map((e) => e.bowlerId))) {
    const bowled = balls.filter((e) => e.bowlerId === id);
    bowlers[id] = {
      legalBalls: bowled.filter(legal).length, runsConceded: sum(bowled, charged), wickets: bowled.filter(bowlersWicket).length,
      wides: bowled.filter((e) => e.extraType === 'WIDE').length, noBalls: bowled.filter((e) => e.extraType === 'NO_BALL').length,
      maidens: overs.filter((o) => o.filter(legal).length === 6 && o.every((e) => e.bowlerId === id) && sum(o, charged) === 0).length,
    };
  }
  return {
    total: sum(forBatting, (e) => e.batterRuns + e.extraRuns),
    wickets: events.filter((e) => e.dismissalType && e.dismissalType !== 'RETIRED_NOT_OUT').length,
    legalBalls: balls.filter(legal).length,
    extras: {
      byes: sum(balls, (e) => (e.extraType === 'BYE' ? e.extraRuns : e.noBallRunsType === 'BYE' ? e.extraRuns - 1 : 0)),
      legByes: sum(balls, (e) => (e.extraType === 'LEG_BYE' ? e.extraRuns : e.noBallRunsType === 'LEG_BYE' ? e.extraRuns - 1 : 0)),
      wides: sum(balls, (e) => (e.extraType === 'WIDE' ? e.extraRuns : 0)),
      noBalls: balls.filter((e) => e.extraType === 'NO_BALL').length,
      penalties: sum(forBatting, (e) => (e.extraType === 'PENALTY' ? e.extraRuns : 0)),
    },
    batters, bowlers,
  };
}

/** Two physical ends. The striker's end alternates each over; the batters only move when they run. */
function createPitch() {
  const at = { north: null, south: null };
  let legalBalls = 0;
  const strikersEnd = () => (Math.floor(legalBalls / 6) % 2 === 0 ? 'north' : 'south');
  const other = (end) => (end === 'north' ? 'south' : 'north');
  return {
    onStrike: () => at[strikersEnd()],
    offStrike: () => at[other(strikersEnd())],
    play(e) {
      if (e.extraType === 'PENALTY') return;
      at[strikersEnd()] ??= e.batterId;
      at[other(strikersEnd())] ??= e.nonStrikerId;
      for (let i = 0; i < e.crossings; i += 1) [at.north, at.south] = [at.south, at.north];
      if (e.dismissedPlayerId) at[at.north === e.dismissedPlayerId ? 'north' : 'south'] = null;
      if (e.kind === 'BALL' && !['WIDE', 'NO_BALL'].includes(e.extraType)) legalBalls += 1;
    },
  };
}

const NEAR_TARGET = ['RUNS_BEYOND_TARGET', 'WICKET_AFTER_WIN'];

/** Plays a random innings, comparing the engine with the pitch after every event. */
function randomInnings(options, random, wicketRate, prefix, seen) {
  let state = newInnings(options);
  const pitch = createPitch();
  const rows = [];
  while (state.status === 'IN_PROGRESS') {
    if (rows.length > 700) throw new Error('the random innings never ended');
    const input = randomEvent(state, random, { wicketRate });
    let next;
    try {
      next = applyEvent(state, input, `${prefix}${rows.length + 1}`);
    } catch (error) {
      // Close to the target, a random event can score too many runs. Anything else is a fault in the engine or test.
      if (state.target === null || !NEAR_TARGET.includes(error.code)) throw error;
      continue;
    }
    const event = normalizeEvent(input);
    pitch.play(event);
    rows.push({ id: `${prefix}${rows.length + 1}`, sequence: rows.length + 1, ...event });
    seen.add(event.dismissalType ?? event.extraType);
    state = next;
    if ((state.striker ?? null) !== pitch.onStrike() || (state.nonStriker ?? null) !== pitch.offStrike()) {
      throw new Error(`strike differs after event ${rows.length}: engine ${state.striker}/${state.nonStriker}, reference ${pitch.onStrike()}/${pitch.offStrike()}`);
    }
  }
  return { state, rows };
}

function engineFigures(state) {
  const only = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k]]));
  return {
    total: state.total, wickets: state.wickets, legalBalls: state.legalBalls, extras: state.extras,
    batters: Object.fromEntries(Object.entries(state.batters).map(([id, b]) => [id, { ...only(b, ['runs', 'balls', 'fours', 'sixes']), out: b.status === 'OUT' }])),
    bowlers: Object.fromEntries(Object.entries(state.bowlers).map(([id, b]) => [id, only(b, ['legalBalls', 'runsConceded', 'wickets', 'wides', 'noBalls', 'maidens'])])),
  };
}

describe('engine against an independent scorer', () => {
  it.each([['T20I', 120], ['ODI', 30]])('%s: %i random matches agree on every figure and every change of strike', (format, count) => {
    const rules = FORMAT_RULES[format];
    const seen = new Set();
    const results = new Set();
    for (let seed = 1; seed <= count; seed += 1) {
      const random = seeded(seed * 7919 + rules.maxOvers);
      const wicketRate = [0.02, 0.05, 0.15][seed % 3];
      const label = `${format} seed ${seed}`;
      try {
        const one = randomInnings({ rules }, random, wicketRate, 'x', seen);
        const two = randomInnings({
          rules, battingXI: XI_B, bowlingXI: XI_A, target: one.state.total + 1, openingPenaltyRuns: one.state.penaltiesToOpponent,
        }, random, wicketRate, 'y', seen);

        const firstOwn = referenceScore(one.rows);
        const secondOwn = referenceScore(two.rows);
        // Penalty runs won while bowling belong to that side's own innings.
        const wonByFirst = two.rows.filter((e) => e.penaltyToBowling).length * 5;
        const wonBySecond = one.rows.filter((e) => e.penaltyToBowling).length * 5;
        secondOwn.total += wonBySecond;
        secondOwn.extras.penalties += wonBySecond;
        expect(engineFigures(one.state), label).toEqual(firstOwn);
        expect(engineFigures(two.state), label).toEqual(secondOwn);

        // Runs in partnerships, with penalties outside a partnership, make up the total.
        for (const { state } of [one, two]) {
          expect(state.partnerships.reduce((n, p) => n + p.runs, 0), label).toBeLessThanOrEqual(state.total);
          expect(state.total - state.partnerships.reduce((n, p) => n + p.runs, 0), label).toBeLessThanOrEqual(state.extras.penalties);
        }

        const replayed = replayMatch({ rules, first: { teamId: 'A', xi: XI_A }, second: { teamId: 'B', xi: XI_B }, innings: [{ rows: one.rows }, { rows: two.rows }] });
        expect(replayed.innings.map((i) => i.state), label).toEqual([one.state, two.state]);
        const [a, b] = [firstOwn.total + wonByFirst, secondOwn.total];
        const expected = a === b ? ['TIE', null, null] : a > b ? ['WIN_BY_RUNS', 'A', a - b] : ['WIN_BY_WICKETS', 'B', 10 - secondOwn.wickets];
        expect([replayed.result.type, replayed.result.winnerTeamId, replayed.result.margin], label).toEqual(expected);
        results.add(replayed.result.type);
      } catch (error) {
        error.message = `${label}: ${error.message}`;
        throw error;
      }
    }
    // The random matches must really cover the rules, or agreeing would mean little.
    const needed = ['NONE', 'WIDE', 'NO_BALL', 'BYE', 'LEG_BYE', 'PENALTY', 'BOWLED', 'CAUGHT', 'LBW', 'STUMPED', 'HIT_WICKET', 'RUN_OUT', 'RETIRED_NOT_OUT'];
    expect(needed.filter((type) => !seen.has(type))).toEqual([]);
    expect(results.has('WIN_BY_RUNS') && results.has('WIN_BY_WICKETS')).toBe(true);
  }, 60_000);

  it('the same history always gives the same state, whatever order the rows arrive in', () => {
    const { rows, state } = randomInnings({}, seeded(42), 0.05, 'x', new Set());
    const config = { rules: FORMAT_RULES.T20I, battingXI: XI_A, bowlingXI: XI_B };
    expect(replayInnings(config, rows).state).toEqual(state);
    expect(replayInnings(config, [...rows].reverse()).state).toEqual(state);
  });
});
