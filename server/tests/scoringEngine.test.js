import { describe, it, expect } from 'vitest';
import { applyEvent, closeForNoBatter, needsBatter } from '../src/scoring/engine.js';
import { FORMAT_RULES, normalizeEvent } from '../src/scoring/rules.js';
import { describeInnings, effectiveHistory, replayInnings, replayMatch, resultText } from '../src/scoring/match.js';
import { deriveTables } from '../src/scoring/records.js';
import { BOWLED, NO_BALL, WIDE, XI_A, XI_B, complete, dots, newInnings, play } from './helpers/scoring.js';

// Phase 6 scoring rules. Expected values are worked out by hand from the laws, never copied from engine output.
const start = newInnings;
const T20 = FORMAT_RULES.T20I;
const code = (fn) => { try { fn(); } catch (error) { return error.code; } return 'accepted'; };
const refuses = (state, event, expected) => expect(code(() => play(state, event))).toBe(expected);
const four = { batterRuns: 4, isBoundary: true };
const six = { batterRuns: 6, isBoundary: true };
const wicketOn = (type, extra = {}) => ({ dismissalType: type, out: 'striker', ...extra });

describe('runs off the bat', () => {
  it('dot ball: a legal ball faced, no runs, same striker', () => {
    const s = play(start(), 0);
    expect(s).toMatchObject({ total: 0, legalBalls: 1, striker: 'a1', nonStriker: 'a2' });
    expect(s.batters.a1).toMatchObject({ runs: 0, balls: 1 });
  });

  it.each([[1, 'a2'], [2, 'a1'], [3, 'a2']])('%i run(s): striker is then %s', (runs, striker) => {
    const s = play(start(), runs);
    expect(s).toMatchObject({ total: runs, striker });
    expect(s.batters.a1).toMatchObject({ runs, balls: 1, fours: 0, sixes: 0 });
    expect(s.bowlers.b1.runsConceded).toBe(runs);
  });

  it('boundary four and six count as such and keep the strike', () => {
    const s = play(start(), four, six);
    expect(s).toMatchObject({ total: 10, striker: 'a1' });
    expect(s.batters.a1).toMatchObject({ runs: 10, balls: 2, fours: 1, sixes: 1 });
  });

  it('four runs that were run are not a boundary four', () => {
    expect(play(start(), 4).batters.a1).toMatchObject({ runs: 4, fours: 0 });
  });

  it('a single plus four overthrows is five to the batter, no boundary four, and changes the strike', () => {
    const s = play(start(), { batterRuns: 5, isBoundary: true });
    expect(s.batters.a1).toMatchObject({ runs: 5, fours: 0 });
    expect(s.striker).toBe('a2');
  });

  it('a short run: two crossings but one run keeps the original striker', () => {
    expect(play(start(), { batterRuns: 1, crossings: 2 })).toMatchObject({ total: 1, striker: 'a1' });
  });
});

describe('extras', () => {
  it('wide: one extra, charged to the bowler, not a legal ball and not faced', () => {
    const s = play(start(), WIDE);
    expect(s).toMatchObject({ total: 1, legalBalls: 0, striker: 'a1' });
    expect(s.extras.wides).toBe(1);
    expect(s.batters.a1.balls).toBe(0);
    expect(s.bowlers.b1).toMatchObject({ runsConceded: 1, wides: 1, legalBalls: 0 });
  });

  it('several wides, one of them run: all runs are wides and the run changes the strike', () => {
    const s = play(start(), WIDE, WIDE, { extraType: 'WIDE', extraRuns: 2 });
    expect(s).toMatchObject({ total: 4, legalBalls: 0, striker: 'a2' });
    expect(s.bowlers.b1).toMatchObject({ runsConceded: 4, wides: 3 });
  });

  it('five wides to the boundary keep the strike', () => {
    expect(play(start(), { extraType: 'WIDE', extraRuns: 5, isBoundary: true })).toMatchObject({ total: 5, striker: 'a1' });
  });

  it('no-ball: one extra, charged to the bowler, faced by the batter, not a legal ball', () => {
    const s = play(start(), NO_BALL);
    expect(s).toMatchObject({ total: 1, legalBalls: 0, freeHit: true });
    expect(s.batters.a1).toMatchObject({ runs: 0, balls: 1 });
    expect(s.bowlers.b1).toMatchObject({ runsConceded: 1, noBalls: 1 });
  });

  it('no-ball hit for four: four to the batter, one no-ball, five charged to the bowler', () => {
    const s = play(start(), { ...NO_BALL, ...four });
    expect(s).toMatchObject({ total: 5 });
    expect(s.batters.a1).toMatchObject({ runs: 4, fours: 1 });
    expect(s.extras.noBalls).toBe(1);
    expect(s.bowlers.b1.runsConceded).toBe(5);
  });

  it.each([['BYE', 'byes'], ['LEG_BYE', 'legByes']])('no-ball plus two %s: only the no-ball is charged to the bowler', (noBallRunsType, bucket) => {
    const s = play(start(), { extraType: 'NO_BALL', extraRuns: 3, noBallRunsType });
    expect(s.total).toBe(3);
    expect(s.extras).toMatchObject({ noBalls: 1, [bucket]: 2 });
    expect(s.bowlers.b1.runsConceded).toBe(1);
  });

  it.each([['BYE', 'byes'], ['LEG_BYE', 'legByes']])('%s: a legal ball, faced, not charged to the bowler, strike changes', (extraType, bucket) => {
    const s = play(start(), { extraType, extraRuns: 1 });
    expect(s).toMatchObject({ total: 1, legalBalls: 1, striker: 'a2' });
    expect(s.extras[bucket]).toBe(1);
    expect(s.batters.a1).toMatchObject({ runs: 0, balls: 1 });
    expect(s.bowlers.b1.runsConceded).toBe(0);
  });

  it('penalty runs are extras for the batting side and use no ball', () => {
    const s = play(start(), 1, { kind: 'NON_BALL', extraType: 'PENALTY', extraRuns: 5 });
    expect(s).toMatchObject({ total: 6, legalBalls: 1, striker: 'a2' });
    expect(s.extras.penalties).toBe(5);
    expect(s.bowlers.b1.runsConceded).toBe(1);
  });

  it.each([
    [{ extraType: 'WIDE', extraRuns: 1, batterRuns: 1 }], [{ extraType: 'BYE', extraRuns: 1, batterRuns: 1 }], [{ extraType: 'WIDE' }],
    [{ extraRuns: 2 }], [{ extraType: 'NO_BALL', extraRuns: 3 }], [{ extraType: 'NO_BALL', extraRuns: 2, noBallRunsType: 'BYE', batterRuns: 1 }],
    [{ extraType: 'PENALTY', extraRuns: 5 }], [{ kind: 'NON_BALL', extraType: 'PENALTY', extraRuns: 3 }], [{ penaltyToBowling: true }],
  ])('refuses an impossible combination of runs: %j', (event) => refuses(start(), event, 'INVALID_EXTRAS'));

  it.each([[{ batterRuns: -1 }], [{ batterRuns: 1.5 }], [{ batterRuns: 11 }], [{ batterRuns: 2, isBoundary: true }], [{ batterRuns: '4' }]])(
    'refuses impossible run values: %j', (event) => refuses(start(), event, 'INVALID_EVENT'));
});

describe('free hit', () => {
  it('follows every no-ball, survives a wide or another no-ball, and ends with a legal ball', () => {
    const s = play(start(), NO_BALL, WIDE);
    expect(s.freeHit).toBe(true);
    expect(play(s, NO_BALL).freeHit).toBe(true);
    expect(play(s, 0).freeHit).toBe(false);
  });

  it.each(['BOWLED', 'CAUGHT', 'LBW', 'STUMPED', 'HIT_WICKET'])('a batter cannot be out %s on it', (type) => {
    refuses(play(start(), NO_BALL), wicketOn(type), 'DISMISSAL_NOT_ALLOWED');
  });

  it('a wide on a free hit does not allow a stumping', () => {
    refuses(play(start(), NO_BALL), { ...WIDE, ...wicketOn('STUMPED') }, 'DISMISSAL_NOT_ALLOWED');
  });

  it('run out is still possible', () => {
    expect(play(start(), NO_BALL, wicketOn('RUN_OUT', { crossings: 0 })).wickets).toBe(1);
  });
});

describe('dismissals', () => {
  it.each(['BOWLED', 'CAUGHT', 'LBW', 'STUMPED', 'HIT_WICKET'])('%s: the bowler gets the wicket and the new batter faces', (type) => {
    const s = play(start(), wicketOn(type));
    expect(s).toMatchObject({ wickets: 1, legalBalls: 1, striker: null, nonStriker: 'a2' });
    expect(s.batters.a1).toMatchObject({ status: 'OUT', balls: 1 });
    expect(s.bowlers.b1.wickets).toBe(1);
    expect(play(s, 0).striker).toBe('a3');
  });

  it.each([['RUN_OUT', { crossings: 0 }], ['HIT_BALL_TWICE', {}], ['OBSTRUCTING_FIELD', { crossings: 0 }]])(
    '%s: a wicket for the team but not the bowler', (type, extra) => {
      const s = play(start(), wicketOn(type, extra));
      expect(s.wickets).toBe(1);
      expect(s.bowlers.b1.wickets).toBe(0);
    });

  // [allowed on a wide, allowed on a no-ball]
  it.each([
    ['BOWLED', false, false], ['CAUGHT', false, false], ['LBW', false, false], ['STUMPED', true, false], ['HIT_WICKET', true, false],
    ['RUN_OUT', true, true], ['OBSTRUCTING_FIELD', true, true], ['HIT_BALL_TWICE', false, true],
  ])('%s: on a wide %s, on a no-ball %s', (type, wide, noBall) => {
    const event = wicketOn(type, ['RUN_OUT', 'OBSTRUCTING_FIELD'].includes(type) ? { crossings: 0 } : {});
    refuses(start(), { ...WIDE, ...event }, wide ? 'accepted' : 'DISMISSAL_NOT_ALLOWED');
    refuses(start(), { ...NO_BALL, ...event }, noBall ? 'accepted' : 'DISMISSAL_NOT_ALLOWED');
  });

  it('stumped off a wide: one wide, no legal ball, no ball faced, wicket to the bowler', () => {
    const s = play(start(), { ...WIDE, ...wicketOn('STUMPED', { fielderId: 'b7' }) });
    expect(s).toMatchObject({ total: 1, wickets: 1, legalBalls: 0 });
    expect(s.batters.a1.balls).toBe(0);
    expect(s.bowlers.b1).toMatchObject({ wickets: 1, runsConceded: 1 });
  });

  // Run outs: [completed runs, crossings, who is out, striker next, non-striker next]. null is the new batter's end.
  it.each([
    [0, 0, 'striker', null, 'a2'], // sent back, out at the striker's end
    [0, 1, 'striker', 'a2', null], // crossed, striker out at the bowler's end
    [0, 1, 'nonStriker', null, 'a1'], // crossed, non-striker out at the striker's end
    [1, 1, 'nonStriker', null, 'a1'], // one run done, turned back on the second
    [1, 2, 'nonStriker', 'a1', null], // one run done, crossed on the second
    [2, 3, 'striker', 'a2', null],
  ])('run out after %i run(s) and %i crossing(s), %s out', (batterRuns, crossings, out, striker, nonStriker) => {
    const s = play(start(), { batterRuns, crossings, out, dismissalType: 'RUN_OUT' });
    expect(s).toMatchObject({ total: batterRuns, wickets: 1, striker, nonStriker });
    expect(s.batters.a1.runs).toBe(batterRuns);
  });

  it('a run out needs the number of crossings, at least one per completed run', () => {
    refuses(start(), wicketOn('RUN_OUT'), 'CROSSINGS_REQUIRED');
    refuses(start(), wicketOn('RUN_OUT', { batterRuns: 2, crossings: 1 }), 'INVALID_EVENT');
  });

  it('run out before the ball is bowled: only the non-striker, and no ball counts', () => {
    const s = play(start(), 0, { kind: 'NON_BALL', dismissalType: 'RUN_OUT', out: 'nonStriker', fielderId: 'b1' });
    expect(s).toMatchObject({ wickets: 1, legalBalls: 1, striker: 'a1', nonStriker: null });
    expect(s.bowlers.b1.wickets).toBe(0);
    refuses(start(), { kind: 'NON_BALL', dismissalType: 'RUN_OUT', out: 'striker' }, 'DISMISSAL_NOT_ALLOWED');
  });

  it('timed out: only an incoming batter, a wicket without a ball', () => {
    const s = play(start(), BOWLED, { kind: 'NON_BALL', dismissalType: 'TIMED_OUT', out: 'striker' });
    expect(s).toMatchObject({ wickets: 2, legalBalls: 1 });
    expect(s.batters.a3).toMatchObject({ status: 'OUT', balls: 0 });
    refuses(play(start(), 0), { kind: 'NON_BALL', dismissalType: 'TIMED_OUT', out: 'striker' }, 'DISMISSAL_NOT_ALLOWED');
  });

  it('retired out is a wicket. Retired not out is not, and the batter can resume with the same score', () => {
    const retire = (dismissalType) => play(start(), 2, { kind: 'NON_BALL', dismissalType, out: 'striker' });
    expect(retire('RETIRED_OUT').wickets).toBe(1);
    const hurt = retire('RETIRED_NOT_OUT');
    expect(hurt).toMatchObject({ wickets: 0, striker: null });
    refuses(retire('RETIRED_OUT'), { batterId: 'a1' }, 'BATTER_NOT_AVAILABLE');
    const back = play(hurt, BOWLED, { batterId: 'a1', batterRuns: 1 });
    expect(back.batters.a1).toMatchObject({ runs: 3, balls: 2, status: 'NOT_OUT', order: 1 });
  });

  it.each([
    ['nobody named', { dismissalType: 'BOWLED' }, 'INVALID_DISMISSAL'],
    ['an unnamed type', wicketOn('OTHER'), 'INVALID_DISMISSAL'],
    ['the non-striker bowled', { dismissalType: 'BOWLED', out: 'nonStriker' }, 'DISMISSAL_NOT_ALLOWED'],
    ['runs on a catch', wicketOn('CAUGHT', { batterRuns: 1 }), 'INVALID_EVENT'],
    ['a player who is not batting', { dismissalType: 'RUN_OUT', dismissedPlayerId: 'a9', crossings: 0 }, 'DISMISSAL_NOT_ALLOWED'],
    ['a fielder for bowled', wicketOn('BOWLED', { fielderId: 'b3' }), 'INVALID_DISMISSAL'],
    ['a fielder from the batting side', wicketOn('CAUGHT', { fielderId: 'a5' }), 'PLAYER_NOT_IN_XI'],
    ['a stumping by the bowler', wicketOn('STUMPED', { fielderId: 'b1' }), 'INVALID_DISMISSAL'],
    ['a wicket on a boundary', { ...four, ...wicketOn('RUN_OUT', { crossings: 4 }) }, 'DISMISSAL_NOT_ALLOWED'],
    ['timed out on a ball', wicketOn('TIMED_OUT'), 'DISMISSAL_NOT_ALLOWED'],
    ['bowled without a ball', { kind: 'NON_BALL', ...wicketOn('BOWLED') }, 'DISMISSAL_NOT_ALLOWED'],
  ])('refuses %s', (_, event, expected) => refuses(start(), event, expected));
});

describe('overs, strike and bowlers', () => {
  it('an over is six legal balls, and the ends change after it', () => {
    const s = play(start(), dots(6));
    expect(s).toMatchObject({ legalBalls: 6, striker: 'a2', nonStriker: 'a1' });
    expect(s.over).toMatchObject({ number: 1, legalBalls: 0 });
  });

  it('wides and no-balls make the over longer', () => {
    const s = play(start(), WIDE, dots(5), NO_BALL);
    expect(s.over).toMatchObject({ number: 0, legalBalls: 5 });
    expect(play(s, 0).over.number).toBe(1);
  });

  it('a single off the last ball keeps the strike for the next over', () => {
    expect(play(start(), dots(5), 1).striker).toBe('a1');
  });

  it('a wicket on the last ball leaves the new batter at the non-striker\'s end', () => {
    expect(play(start(), dots(5), BOWLED)).toMatchObject({ striker: 'a2', nonStriker: null });
  });

  it('refuses the wrong batter on strike, and says who is expected', () => {
    try {
      play(play(start(), 1), { batterId: 'a1', nonStrikerId: 'a2' });
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: 'WRONG_BATTER', details: { expectedStriker: 'a2', expectedNonStriker: 'a1' } });
    }
  });

  it('refuses consecutive overs and an unexplained change of bowler', () => {
    refuses(play(start(), dots(6)), { bowlerId: 'b1' }, 'CONSECUTIVE_OVERS');
    refuses(play(start(), 0), { bowlerId: 'b2' }, 'INVALID_BOWLER');
    refuses(start(), { bowlerReplaced: true }, 'INVALID_BOWLER');
  });

  it('an injured bowler can be replaced mid-over; neither may bowl the next over', () => {
    const s = play(start(), dots(2), { bowlerId: 'b2', bowlerReplaced: true }, dots(3));
    expect(s.bowlers.b1.legalBalls).toBe(2);
    expect(s.bowlers.b2.legalBalls).toBe(4);
    for (const bowlerId of ['b1', 'b2']) refuses(s, { bowlerId }, 'CONSECUTIVE_OVERS');
    refuses(play(start(), 0, { bowlerId: 'b2', bowlerReplaced: true }), { bowlerId: 'b1', bowlerReplaced: true }, 'INVALID_BOWLER');
  });

  it.each([['T20I', 4], ['ODI', 10]])('%s: a bowler may bowl %i overs, and part of an over counts as one', (format, limit) => {
    let s = start({ rules: FORMAT_RULES[format] });
    for (let i = 0; i < limit; i += 1) s = play(s, dots(6).map(() => ({ bowlerId: 'b1' })), dots(6).map(() => ({ bowlerId: 'b2' })));
    expect(s.bowlers.b1.legalBalls).toBe(limit * 6);
    refuses(s, { bowlerId: 'b1' }, 'BOWLER_LIMIT_REACHED');
    let part = play(start(), { bowlerId: 'b1' }, dots(5).map(() => ({ bowlerId: 'b2', bowlerReplaced: true })).map((e, i) => (i ? { bowlerId: 'b2' } : e)));
    for (let i = 0; i < 3; i += 1) part = play(part, dots(6).map(() => ({ bowlerId: 'b3' })), dots(6).map(() => ({ bowlerId: 'b1' })));
    part = play(part, dots(6).map(() => ({ bowlerId: 'b3' })));
    if (format === 'T20I') refuses(part, { bowlerId: 'b1' }, 'BOWLER_LIMIT_REACHED');
  });

  it('maiden: six legal balls with nothing charged to one bowler', () => {
    const maidens = (...events) => play(start(), ...events).bowlers.b1.maidens;
    expect(maidens(dots(6))).toBe(1);
    expect(maidens(dots(4), { extraType: 'BYE', extraRuns: 4, isBoundary: true }, { extraType: 'LEG_BYE', extraRuns: 1 })).toBe(1);
    expect(maidens(dots(5), BOWLED)).toBe(1);
    expect(maidens(dots(5), 1)).toBe(0);
    expect(maidens(WIDE, dots(6))).toBe(0);
    expect(maidens(NO_BALL, dots(6))).toBe(0);
    expect(maidens(dots(5))).toBe(0);
    expect(maidens(dots(3), { bowlerId: 'b2', bowlerReplaced: true }, dots(2))).toBe(0);
  });
});

describe('fall of wickets and partnerships', () => {
  it('records the score and over at each wicket, and runs and balls for each pair', () => {
    const s = play(start(), 1, four, WIDE, BOWLED, 2, { batterRuns: 1, crossings: 1, dismissalType: 'RUN_OUT', out: 'striker' });
    expect(s.fallOfWickets).toEqual([
      { wicketNumber: 1, playerId: 'a2', runs: 6, overText: '0.3', eventId: null },
      { wicketNumber: 2, playerId: 'a3', runs: 9, overText: '0.5', eventId: null },
    ]);
    expect(s.partnerships).toEqual([
      { ordinal: 1, wicketNumber: 1, batter1Id: 'a1', batter2Id: 'a2', runs: 6, balls: 3 },
      { ordinal: 2, wicketNumber: 2, batter1Id: 'a3', batter2Id: 'a1', runs: 3, balls: 2 },
    ]);
  });

  it('a batter retiring not out splits the partnership for the same wicket', () => {
    const s = play(start(), 2, { kind: 'NON_BALL', dismissalType: 'RETIRED_NOT_OUT', out: 'striker' }, 1);
    expect(s.partnerships.map((p) => [p.ordinal, p.wicketNumber, p.runs])).toEqual([[1, 1, 2], [2, 1, 1]]);
  });
});

describe('end of an innings', () => {
  const allOut = () => play(start(), 1, Array(10).fill(BOWLED));

  it('all out at ten wickets, and nothing more can be bowled', () => {
    const s = allOut();
    expect(s).toMatchObject({ wickets: 10, status: 'COMPLETED', endReason: 'ALL_OUT', total: 1 });
    refuses(s, { batterId: 'a1', nonStrikerId: 'a2' }, 'INNINGS_COMPLETE');
  });

  it.each([['T20I', 120], ['ODI', 300]])('%s ends after %i legal balls', (format, balls) => {
    const s = play(start({ rules: FORMAT_RULES[format] }), dots(balls - 1));
    expect(s.status).toBe('IN_PROGRESS');
    expect(play(s, WIDE).status).toBe('IN_PROGRESS');
    expect(play(s, 0)).toMatchObject({ status: 'COMPLETED', endReason: 'OVERS_COMPLETE', legalBalls: balls });
  });

  it('can be closed early only when a batter has left and nobody can come in', () => {
    const playing = play(start(), 0);
    expect(code(() => closeForNoBatter(structuredClone(playing)))).toBe('INNINGS_NOT_COMPLETE');
    const waiting = play(playing, BOWLED);
    expect(needsBatter(waiting)).toBe(true);
    closeForNoBatter(waiting);
    expect(waiting).toMatchObject({ status: 'COMPLETED', endReason: 'NO_BATTER_AVAILABLE' });
  });

  it('penalty runs from the last ball still count after the innings', () => {
    expect(play(allOut(), { batterId: 'a1', nonStrikerId: 'a2', kind: 'NON_BALL', extraType: 'PENALTY', extraRuns: 5 }).total).toBe(6);
  });
});

/** Plays both innings through the same replay the service uses. Team A bats first. */
function match(firstEvents, secondEvents) {
  const rows = (events, options) => {
    let s = start(options);
    return events.flat().map((e, i) => {
      const event = complete(s, typeof e === 'number' ? { batterRuns: e } : e);
      s = applyEvent(s, event);
      return { id: `${options?.target ? 'y' : 'x'}${i + 1}`, sequence: i + 1, ...normalizeEvent(event) };
    });
  };
  const sides = { rules: T20, first: { teamId: 'A', xi: XI_A }, second: { teamId: 'B', xi: XI_B } };
  const one = { rows: rows(firstEvents) };
  const { state } = replayMatch({ ...sides, innings: [one] }).innings[0];
  const two = { rows: rows(secondEvents, { battingXI: XI_B, bowlingXI: XI_A, target: state.total + 1, openingPenaltyRuns: state.penaltiesToOpponent }) };
  return { ...replayMatch({ ...sides, innings: [one, two] }), one, two, sides };
}

const TEN = Array(10).fill(BOWLED);
const penalty = (penaltyToBowling) => ({ kind: 'NON_BALL', extraType: 'PENALTY', extraRuns: 5, penaltyToBowling });

describe('targets and results', () => {
  it('target is one more than the first innings, and reaching it wins by wickets', () => {
    const m = match([four, TEN], [BOWLED, 4, 1]);
    expect(m.innings[1].state).toMatchObject({ target: 5, endReason: 'TARGET_REACHED' });
    expect(m.result).toEqual({ type: 'WIN_BY_WICKETS', winnerTeamId: 'B', margin: 9, byPenaltyRuns: false });
    expect(resultText(m.result, 'Bravo')).toBe('Bravo won by 9 wickets');
  });

  it('falling short loses by runs, equal scores tie, and an unfinished chase has no result yet', () => {
    const lost = match([six, TEN], [four, TEN]);
    expect(lost.result).toMatchObject({ type: 'WIN_BY_RUNS', winnerTeamId: 'A', margin: 2 });
    expect(resultText({ ...lost.result, margin: 1 }, 'Alpha')).toBe('Alpha won by 1 run');
    expect(match([four, TEN], [four, TEN]).result).toMatchObject({ type: 'TIE', winnerTeamId: null });
    expect(match([four, TEN], [four]).result).toBeNull();
  });

  it('runs after the winning run do not count, but a boundary counts in full', () => {
    const chase = start({ target: 2 });
    refuses(play(chase, 1), 2, 'RUNS_BEYOND_TARGET');
    expect(play(chase, 1, four)).toMatchObject({ total: 5, endReason: 'TARGET_REACHED' });
  });

  it('with one run needed, a no-ball or wide wins at once: nothing off the bat and no wicket counts', () => {
    const chase = start({ target: 1 });
    expect(play(chase, NO_BALL)).toMatchObject({ total: 1, endReason: 'TARGET_REACHED' });
    refuses(chase, { ...NO_BALL, ...six }, 'RUNS_BEYOND_TARGET');
    refuses(chase, { ...WIDE, ...wicketOn('STUMPED') }, 'WICKET_AFTER_WIN');
  });

  it('penalty runs to the bowling side: added to its coming innings', () => {
    const m = match([six, penalty(true), TEN], [1]);
    expect(m.innings[0].state.total).toBe(6);
    expect(m.innings[1].state).toMatchObject({ target: 7, total: 6, status: 'IN_PROGRESS', extras: { penalties: 5 } });
    // The five runs alone can be enough: the chase is then won before a ball is bowled.
    expect(match([1, penalty(true), TEN], []).innings[1].state).toMatchObject({ target: 2, total: 5, endReason: 'TARGET_REACHED' });
  });

  it('penalty runs while bowling second raise the target and the first innings total', () => {
    const m = match([1, TEN], [1, penalty(true), 0]);
    expect(m.innings[1].state.target).toBe(7);
    expect(describeInnings(m.innings[0])).toMatchObject({ total: 6, extras: { penalties: 5 } });
    expect(m.result).toBeNull();
  });

  it('a penalty after the last wicket can still win the match', () => {
    const m = match([1, TEN], [TEN, { batterId: 'b1', nonStrikerId: 'b2', ...penalty(false) }]);
    expect(m.result).toMatchObject({ type: 'WIN_BY_WICKETS', winnerTeamId: 'B', byPenaltyRuns: true });
    expect(resultText(m.result, 'Bravo')).toBe('Bravo won by penalty runs');
  });

  it('run rate and required run rate', () => {
    const m = match([six, six, dots(1), TEN], [1, 0, 0]);
    expect(describeInnings(m.innings[0])).toMatchObject({ total: 12, overs: '2.1', runRate: 5.54 });
    // 12 needed from 117 balls.
    expect(describeInnings(m.innings[1])).toMatchObject({ runsNeeded: 12, ballsRemaining: 117, requiredRunRate: 0.62, runRate: 2 });
    expect(describeInnings({ state: start(), latePenaltyRuns: 0 }).runRate).toBeNull();
  });

  it('no result and abandoned have their own wording', () => {
    expect(resultText({ type: 'NO_RESULT' })).toBe('No result');
    expect(resultText({ type: 'ABANDONED' })).toBe('Match abandoned without a ball bowled');
  });
});

describe('history and corrections', () => {
  const history = (...events) => {
    let s = start();
    return events.flat().map((e, i) => {
      const event = complete(s, typeof e === 'number' ? { batterRuns: e } : e);
      s = applyEvent(s, event);
      return { id: `d${i + 1}`, sequence: i + 1, ...normalizeEvent(event) };
    });
  };
  const config = { rules: T20, battingXI: XI_A, bowlingXI: XI_B };
  const score = (rows) => replayInnings(config, rows).state;
  const fix = (rows, id, change, sequence = rows.length + 1) => ({
    ...rows.find((r) => r.id === id), ...change, id: `fix${sequence}`, sequence, correctsDeliveryId: id, correctionType: 'REPLACEMENT',
  });

  it('a corrected history gives the same score as recording it correctly the first time', () => {
    const wrong = history(four, 0, 1, 0);
    const right = history(six, 0, 1, 0);
    const corrected = [...wrong, fix(wrong, 'd1', { batterRuns: 6 })];
    expect(score(corrected)).toEqual(score(right));
    expect(wrong[0].batterRuns).toBe(4);
  });

  it('keeps playing order, follows a chain to its newest row, and leaves out a reversed event', () => {
    const rows = history(1, 2, 0);
    const first = fix(rows, 'd2', { batterRuns: 4, isBoundary: true, crossings: 0 });
    const second = { ...first, id: 'fix5', sequence: 5, correctsDeliveryId: 'fix4', batterRuns: 0, isBoundary: false };
    expect(effectiveHistory([...rows, first, second]).map((r) => r.id)).toEqual(['d1', 'fix5', 'd3']);
    const reversed = { ...second, id: 'fix6', sequence: 6, correctsDeliveryId: 'fix5', correctionType: 'REVERSAL' };
    expect(effectiveHistory([...rows, first, second, reversed]).map((r) => r.id)).toEqual(['d1', 'd3']);
    expect(score([reversed, ...rows, second, first]).total).toBe(1);
  });

  it('a correction that makes a later ball impossible is refused and names that ball', () => {
    const rows = history(1, 0, 0);
    try {
      score([...rows, fix(rows, 'd1', { batterRuns: 2, crossings: 2 })]);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: 'WRONG_BATTER', at: { deliveryId: 'd2', sequence: 2 } });
    }
  });

  it('refuses a second innings when a correction leaves the first unfinished', () => {
    const m = match([four, TEN], [1]);
    const last = m.one.rows.at(-1);
    const reversal = { ...last, id: 'r', sequence: 99, correctsDeliveryId: last.id, correctionType: 'REVERSAL' };
    expect(code(() => replayMatch({ ...m.sides, innings: [{ rows: [...m.one.rows, reversal] }, m.two] }))).toBe('PREVIOUS_INNINGS_INCOMPLETE');
  });

  it('never changes the state it is given, and a refused event leaves nothing behind', () => {
    const s = play(start(), 1, four);
    const copy = structuredClone(s);
    play(s, BOWLED);
    refuses(s, { bowlerId: 'b9' }, 'INVALID_BOWLER');
    expect(s).toEqual(copy);
  });
});

describe('stored statistics', () => {
  it('writes scorecard text for each way of getting out', () => {
    const nameOf = (id) => id.toUpperCase();
    const text = (event) => deriveTables({ state: play(start(), event), latePenaltyRuns: 0 }, 'i', nameOf).batters.find((b) => b.playerId === 'a1').dismissalText;
    expect(text(0)).toBeNull();
    expect(text(BOWLED)).toBe('b B1');
    expect(text(wicketOn('CAUGHT', { fielderId: 'b4' }))).toBe('c B4 b B1');
    expect(text(wicketOn('CAUGHT', { fielderId: 'b1' }))).toBe('c & b B1');
    expect(text(wicketOn('CAUGHT'))).toBe('c sub b B1');
    expect(text(wicketOn('LBW'))).toBe('lbw b B1');
    expect(text(wicketOn('STUMPED', { fielderId: 'b7' }))).toBe('st B7 b B1');
    expect(text(wicketOn('RUN_OUT', { crossings: 0, fielderId: 'b5' }))).toBe('run out (B5)');
  });
});
