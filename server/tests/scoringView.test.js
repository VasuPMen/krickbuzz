import { describe, it, expect } from 'vitest';
import { allowedDismissals, commentary, eventLabel, historyView, inningsView, nextChoices } from '../src/scoring/view.js';
import { replayInnings } from '../src/scoring/match.js';
import { applyEvent } from '../src/scoring/engine.js';
import { FORMAT_RULES, normalizeEvent } from '../src/scoring/rules.js';
import { BOWLED, NO_BALL, WIDE, XI_A, XI_B, complete, dots, newInnings, play } from './helpers/scoring.js';

const event = (e) => normalizeEvent(complete(newInnings(), e));
const nameOf = (id) => id.toUpperCase();

describe('what the operator reads', () => {
  it.each([
    [{}, '•', 'B1 to A1: no run'],
    [{ batterRuns: 1 }, '1', 'B1 to A1: 1 run'],
    [{ batterRuns: 4 }, '4', 'B1 to A1: 4 runs'],
    [{ batterRuns: 4, isBoundary: true }, '4', 'B1 to A1: FOUR'],
    [{ batterRuns: 6, isBoundary: true }, '6', 'B1 to A1: SIX'],
    [WIDE, '1wd', 'B1 to A1: wide'],
    [{ extraType: 'WIDE', extraRuns: 5, isBoundary: true }, '5wd', 'B1 to A1: wide, 4 more runs to the boundary'],
    [{ ...NO_BALL, batterRuns: 2 }, '3nb', 'B1 to A1: no-ball, 2 runs'],
    [{ extraType: 'NO_BALL', extraRuns: 3, noBallRunsType: 'LEG_BYE' }, '3nb', 'B1 to A1: no-ball, 2 leg byes'],
    [{ extraType: 'BYE', extraRuns: 1 }, '1b', 'B1 to A1: 1 bye'],
    [BOWLED, 'W', 'B1 to A1: OUT! A1 bowled'],
    [{ batterRuns: 1, crossings: 2, dismissalType: 'RUN_OUT', out: 'nonStriker', fielderId: 'b4' }, 'W+1', 'B1 to A1: 1 run, OUT! A2 run out (B4)'],
    [{ kind: 'NON_BALL', dismissalType: 'RETIRED_NOT_OUT', out: 'striker' }, 'ret', 'A1 retires not out'],
    [{ kind: 'NON_BALL', extraType: 'PENALTY', extraRuns: 5, penaltyToBowling: true }, '5p', '5 penalty runs to the bowling side'],
  ])('%j reads as %s, "%s"', (input, label, text) => {
    expect([eventLabel(event(input)), commentary(event(input), nameOf)]).toEqual([label, text]);
  });
});

describe('what the operator may choose', () => {
  it('offers only the dismissals the delivery allows, and fewer on a free hit', () => {
    const normal = allowedDismissals(newInnings());
    expect(normal.WIDE.sort()).toEqual(['HIT_WICKET', 'OBSTRUCTING_FIELD', 'RUN_OUT', 'STUMPED']);
    expect(normal.LEGAL).toContain('CAUGHT');
    const freeHit = allowedDismissals(play(newInnings(), NO_BALL));
    for (const delivery of ['LEGAL', 'NO_BALL']) expect(freeHit[delivery].sort()).toEqual(['HIT_BALL_TWICE', 'OBSTRUCTING_FIELD', 'RUN_OUT']);
    expect(freeHit.WIDE.sort()).toEqual(['OBSTRUCTING_FIELD', 'RUN_OUT']);
  });

  it('every offered batter and bowler is accepted by the engine, and nobody else is', () => {
    const state = play(newInnings(), dots(6), BOWLED, dots(5), { kind: 'NON_BALL', dismissalType: 'RETIRED_NOT_OUT', out: 'striker' });
    const { batters, bowlers, newOver } = nextChoices(state);
    expect(newOver).toBe(true);
    const accepts = (change) => { try { applyEvent(state, complete(state, change)); return true; } catch { return false; } };
    const end = state.striker === null ? 'batterId' : 'nonStrikerId';
    expect(XI_A.filter((id) => accepts({ [end]: id }))).toEqual(XI_A.filter((id) => batters.includes(id)));
    expect(XI_B.filter((id) => accepts({ bowlerId: id }))).toEqual(bowlers);
    expect(nextChoices(play(newInnings(), Array(10).fill(BOWLED)))).toBeNull();
  });
});

describe('scorecard and history', () => {
  it('groups overs, keeps corrected rows visible and says what happened to them', () => {
    let state = newInnings();
    const rows = [{ batterRuns: 1 }, WIDE, {}, {}, {}, {}, {}, { batterRuns: 2 }].map((e, i) => {
      const input = complete(state, e);
      state = applyEvent(state, input);
      return { id: `d${i + 1}`, sequence: i + 1, correctsDeliveryId: null, correctionType: null, overNumber: 0, ballInOver: 1, ...normalizeEvent(input) };
    });
    rows.push({ ...rows[7], id: 'fix', sequence: 9, correctsDeliveryId: 'd8', correctionType: 'REPLACEMENT', batterRuns: 0, crossings: 0 });
    const config = { rules: FORMAT_RULES.T20I, battingXI: XI_A, bowlingXI: XI_B };
    const entry = { teamId: 'A', latePenaltyRuns: 0, ...replayInnings(config, rows) };
    const view = inningsView(entry, { id: 'i', number: 1, version: 9, lastSequence: 9, status: 'IN_PROGRESS' }, rows, nameOf);
    expect(view).toMatchObject({ total: 2, overs: '1.1', version: 9 });
    expect(view.overSummaries).toMatchObject([
      { overNumber: 1, runs: 2, bowler: 'B1', balls: ['1', '1wd', '•', '•', '•', '•', '•'].map((label) => ({ label })) },
      { overNumber: 2, runs: 0, bowler: 'B2', balls: [{ id: 'fix', label: '•' }] },
    ]);
    expect(view.batters.map((b) => b.name)).toEqual(['A1', 'A2']);
    const history = historyView(entry, rows, nameOf, new Map([['d8', 'Only one crossed']]));
    expect(history.map((h) => [h.sequence, h.status, h.over])).toEqual([
      [9, 'CURRENT', '1.1'], [8, 'CORRECTED', '0.1'], [7, 'CURRENT', '0.6'], [6, 'CURRENT', '0.5'], [5, 'CURRENT', '0.4'],
      [4, 'CURRENT', '0.3'], [3, 'CURRENT', '0.2'], [2, 'CURRENT', '0.2'], [1, 'CURRENT', '0.1'],
    ]);
    expect(history[0]).toMatchObject({ correctsSequence: 8, reason: 'Only one crossed' });
  });
});
