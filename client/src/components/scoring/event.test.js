import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildEvent, formFromEvent, newKey } from './event.js';

const players = { batterId: 'a', nonStrikerId: 'b', bowlerId: 'c' };
const build = (form) => buildEvent({ ...players, delivery: 'LEGAL', runs: 0, ...form });

test('each button becomes the event the API expects', () => {
  const cases = [
    [{ runs: 1 }, { batterRuns: 1 }],
    [{ runs: 4, boundary: true }, { batterRuns: 4, isBoundary: true }],
    [{ delivery: 'WIDE' }, { extraType: 'WIDE', extraRuns: 1 }],
    [{ delivery: 'WIDE', runs: 4, boundary: true }, { extraType: 'WIDE', extraRuns: 5, isBoundary: true }],
    [{ delivery: 'NO_BALL' }, { extraType: 'NO_BALL', extraRuns: 1, batterRuns: 0 }],
    [{ delivery: 'NO_BALL', runs: 6, boundary: true }, { extraType: 'NO_BALL', extraRuns: 1, batterRuns: 6, isBoundary: true }],
    [{ delivery: 'NO_BALL', runs: 2, runSource: 'LEG_BYE' }, { extraType: 'NO_BALL', extraRuns: 3, noBallRunsType: 'LEG_BYE' }],
    [{ delivery: 'BYE', runs: 2 }, { extraType: 'BYE', extraRuns: 2 }],
    [{ dismissalType: 'CAUGHT', fielderId: 'f' }, { batterRuns: 0, dismissalType: 'CAUGHT', dismissedPlayerId: 'a', fielderId: 'f' }],
    [{ dismissalType: 'RUN_OUT', out: 'nonStriker', runs: 1, crossings: 2 }, { batterRuns: 1, crossings: 2, dismissalType: 'RUN_OUT', dismissedPlayerId: 'b' }],
    [{ delivery: 'BYE', dismissalType: 'RUN_OUT', crossings: 0 }, { batterRuns: 0, crossings: 0, dismissalType: 'RUN_OUT', dismissedPlayerId: 'a' }],
    [{ bowlerReplaced: true }, { batterRuns: 0, bowlerReplaced: true }],
  ];
  for (const [form, expected] of cases) assert.deepEqual(build(form), { ...players, ...expected });
});

test('opening a recorded ball for correction and saving it unchanged gives the same ball', () => {
  const recorded = { ...players, batterRuns: 0, extraType: 'NONE', extraRuns: 0, noBallRunsType: null, isBoundary: false, crossings: 0, dismissalType: null, dismissedPlayerId: null, fielderId: null };
  const cases = [
    {}, { batterRuns: 3, crossings: 3 }, { batterRuns: 6, isBoundary: true }, { extraType: 'WIDE', extraRuns: 3, crossings: 2 },
    { extraType: 'NO_BALL', extraRuns: 2, noBallRunsType: 'BYE', crossings: 1 }, { extraType: 'LEG_BYE', extraRuns: 4, isBoundary: true },
    { batterRuns: 1, crossings: 2 }, { dismissalType: 'RUN_OUT', dismissedPlayerId: 'b', fielderId: 'f', batterRuns: 1, crossings: 1 },
  ];
  for (const change of cases) {
    const event = { ...recorded, ...change };
    const rebuilt = { ...recorded, ...buildEvent(formFromEvent(event)) };
    // Left out, crossings follow the runs; the server fills them in.
    if (buildEvent(formFromEvent(event)).crossings === undefined) rebuilt.crossings = event.crossings;
    assert.deepEqual(rebuilt, event);
  }
  assert.equal(formFromEvent({ ...recorded, batterRuns: 1, crossings: 1 }).crossings, '');
});

test('keys are long, plain and different', () => {
  const keys = new Set(Array.from({ length: 100 }, newKey));
  assert.equal(keys.size, 100);
  for (const key of keys) assert.match(key, /^[0-9a-f]{32}$/);
});
