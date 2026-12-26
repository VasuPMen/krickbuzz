import { describe, it, expect } from 'vitest';
import { createAsk, createModels } from '../src/ai/provider.js';
import { groundingProblems } from '../src/ai/evidence.js';
import { createQuestionGraph, createTools } from '../src/ai/graph.js';
import { z } from 'zod';

// Phase 11 rules without a network: every model here is a stand-in with a fixed answer.
const schema = z.object({ ok: z.boolean() });
const model = (behave) => ({ calls: 0, withStructuredOutput() { return { invoke: async (messages, options) => { this.calls += 1; return behave({ messages, options, call: this.calls }); } }; } });
const good = () => model(() => ({ raw: { usage_metadata: { total_tokens: 7 } }, parsed: { ok: true } }));
const failing = (error) => model(() => { throw error; });
const setup = (entries, options) => { const logs = []; const log = (o) => logs.push(o); return { logs, ask: createAsk({ models: entries.map(([name, m]) => ({ name, model: m })), logger: { info: log, warn: log }, ...options }) }; };

describe('providers', () => {
  it('uses the chosen provider first and only configured ones', () => {
    const all = { GROQ_API_KEY: 'k', GROQ_MODEL: 'm', GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm' };
    const names = (config) => createModels(config).map((m) => m.name);
    expect(names({ ...all, AI_PROVIDER: 'groq' })).toEqual(['groq', 'gemini']);
    expect(names({ ...all, AI_PROVIDER: 'gemini' })).toEqual(['gemini', 'groq']);
    expect(names({ ...all, GEMINI_API_KEY: undefined })).toEqual(['groq']);
    expect(names({})).toEqual([]);
  });

  it('falls back to the second provider; a refused key is not tried twice, a server fault is', async () => {
    const [denied, broken, second] = [failing(Object.assign(new Error('key abc'), { status: 401 })), failing(Object.assign(new Error('x'), { status: 503 })), good()];
    const { ask, logs } = setup([['groq', denied], ['other', broken], ['gemini', second]]);
    expect(await ask({ schema, purpose: 't', messages: [] })).toEqual({ data: { ok: true }, provider: 'gemini', tokens: 7 });
    expect([denied.calls, broken.calls, second.calls]).toEqual([1, 2, 1]);
    expect(JSON.stringify(logs)).not.toContain('key abc');
  });

  it('gives up on a model that never answers, even if it ignores the stop signal', async () => {
    const { ask } = setup([['groq', model(() => new Promise(() => {}))]], { timeoutMs: 50 });
    const started = Date.now();
    await expect(ask({ schema, purpose: 't', messages: [] })).rejects.toMatchObject({ name: 'AiUnavailableError' });
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('rejects an answer in the wrong shape after one more try', async () => {
    const odd = model(() => ({ raw: {}, parsed: { ok: 'maybe' } }));
    await expect(setup([['groq', odd]]).ask({ schema, purpose: 't', messages: [] })).rejects.toMatchObject({ name: 'AiUnavailableError' });
    expect(odd.calls).toBe(2);
  });
});

describe('grounding check', () => {
  const facts = ['Alpha scored 163/7 in 18.4 overs, a run rate of 8.73.', 'Bravo need 24 more runs from 12 balls.'];
  const check = (answer, factIds, prediction) => groundingProblems({ answer, factIds, prediction }, facts).length;
  it.each([
    ['Alpha made 163/7.', [1], 0], ['A run rate of 8.7.', [1], 0], ['They need 24 from 12.', [2], 0], ['It is close.', [2], 0],
    ['Alpha made 164/7.', [1], 1], ['They need 24 runs.', [1], 1], ['Alpha made 163.', [], 1], ['Alpha made 163.', [9], 1], ['A run rate of 8.8.', [1], 1],
  ])('"%s" citing %j: %i problem(s)', (answer, ids, count) => expect(check(answer, ids)).toBe(count));
  it('also checks figures inside a prediction', () => expect(check('Alpha made 163/7.', [1], 'Bravo have a 70% chance')).toBe(1));
});

describe('question workflow', () => {
  const card = { id: 'm1', teamA: { id: 'a', name: 'Alpha' }, teamB: { id: 'b', name: 'Bravo' }, innings: [{ battingTeamId: 'a', scorecard: { totalRuns: 50, wickets: 2 } }], resultSummary: null };
  const other = { ...card, id: 'm2', teamA: { id: 'c', name: 'Charlie' }, innings: [] };
  let live = [card, other];
  const full = { matchId: 'm1', status: 'LIVE', format: 'T20I', tournament: { name: 'Cup' }, venue: { name: 'Ground' }, teams: [card.teamA, card.teamB], toss: null, resultSummary: null, innings: [] };
  const calls = [];
  const data = new Proxy({ listMatches: async ({ group }) => ({ items: group === 'live' ? live : [] }), getMatch: async () => full, listTeams: async () => ({ items: [] }), listPlayers: async () => ({ items: [] }) }, {
    get: (target, name) => (...args) => { calls.push(name); if (!target[name]) throw new Error(`unexpected ${String(name)}`); return target[name](...args); },
  });
  const run = (answers, input = {}) => {
    calls.length = 0;
    const asked = [];
    const ask = async (request) => { asked.push(request); const next = answers.shift(); if (!next) throw Object.assign(new Error('x'), { name: 'AiUnavailableError' }); return { data: next, provider: 'groq' }; };
    return createQuestionGraph({ ask, tools: createTools(data) }).invoke({ question: 'Q', actor: { id: 'u', role: 'USER' }, ...input }).then((state) => ({ ...state, asked }));
  };
  const intent = (name) => ({ intent: name, teams: [], players: [], tournament: '' });

  it('answers from facts and returns exactly the facts it used', async () => {
    const { result } = await run([intent('LIVE_MATCHES'), { answer: 'Alpha are 50/2.', prediction: '', factIds: [1, 1] }]);
    expect(result).toMatchObject({ answer: 'Alpha are 50/2.', prediction: null, fallback: false, facts: ['Alpha v Bravo: Alpha 50/2.'] });
  });

  it('loads the whole match when only one is live', async () => {
    live = [card];
    try {
      expect((await run([])).result.facts).toEqual(['Alpha v Bravo, T20I, Cup, at Ground. The match is live.']);
      expect(calls).toContain('getMatch');
    } finally { live = [card, other]; }
  });

  it('gives an invented figure one more chance, then shows official figures instead', async () => {
    const wrong = { answer: 'Alpha are 99/0.', prediction: '', factIds: [1] };
    const repaired = await run([intent('LIVE_MATCHES'), wrong, { answer: 'Alpha are 50/2.', prediction: '', factIds: [1] }]);
    expect([repaired.result.fallback, repaired.attempts]).toEqual([false, 2]);
    expect(repaired.asked[2].messages.at(-1).content).toContain('99 is not in the facts');
    const { result } = await run([intent('LIVE_MATCHES'), { ...wrong }, { ...wrong }]);
    expect(result).toMatchObject({ fallback: true });
    expect(result.facts[0]).toBe('Alpha v Bravo: Alpha 50/2.');
    expect(JSON.stringify(result)).not.toContain('99');
  });

  it.each(['NOT_ALLOWED', 'OFF_TOPIC'])('%s questions read no data and get a fixed answer', async (name) => {
    // Even with a name to look up, nothing is read.
    const { result, asked } = await run([{ ...intent(name), teams: ['Alpha'], players: ['Someone'] }]);
    expect([asked.length, calls.length, result.facts]).toEqual([1, 0, []]);
    expect(result.answer).toMatch(/^I can only (read public cricket data|answer questions about)/);
  });

  it('with no AI at all it still shows official figures', async () => {
    expect((await run([])).result).toMatchObject({ fallback: true, facts: ['Alpha v Bravo: Alpha 50/2.', 'Charlie v Bravo: no ball bowled yet.'] });
  });

  it('nobody reaches a model without being signed in', async () => {
    await expect(run([intent('LIVE_MATCHES')], { actor: null })).rejects.toThrow('authenticated');
  });

  it('the tools can only read public data', () => {
    expect(Object.values(createTools({})).map((t) => t.name).sort()).toEqual(['find_players', 'find_teams', 'get_match', 'get_player', 'get_team', 'get_tournament', 'list_live_matches', 'list_recent_matches', 'list_tournaments']);
  });
});
