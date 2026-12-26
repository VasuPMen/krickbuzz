import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createAuditService } from '../src/services/audit.service.js';
import { createScoringService } from '../src/services/scoring.service.js';
import { teamFigures } from '../src/services/analytics.service.js';
import { playerFigures } from '../src/services/public.service.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { createRetryLogger } from './helpers/retryLogger.js';
import { playMatch } from './helpers/playMatch.js';
import { BOWLED } from './helpers/scoring.js';

// Phase 12 analytics against real PostgreSQL. Every expected figure is worked out by hand from these four short matches:
//   1. Alpha 10 all out (4, 6, ten wickets: 12 balls). Bravo 11/0 (6, 4, 1: 3 balls). Bravo win.
//   2. Alpha 4 all out (11 balls). Bravo 4 all out (11 balls). A tie.
//   3. Alpha 4/0 (1 ball), then rain. No result against Charlie.
//   4. Alpha 6/0, still live. Counted nowhere.
// The first bowler of a side bowls the first over and the second bowler the second.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
const describeDb = testUrl ? (name, fn) => describe(name, fn, 60_000) : describe.skip;

describeDb('Phase 12 analytics against PostgreSQL', () => {
  const tag = `p12${Date.now()}`;
  const four = { batterRuns: 4, isBoundary: true };
  const six = { batterRuns: 6, isBoundary: true };
  const TEN = Array(10).fill(BOWLED);
  const m = {};
  let db;
  let app;
  let cup;
  let empty;
  let teams;
  const player = (code, i) => `${code}${String(i).padStart(2, '0')}-${tag}`;
  const get = async (path, status = 200) => { const res = await request(app).get(`/api/public${path}`); expect(res.status, `${path} ${JSON.stringify(res.body).slice(0, 200)}`).toBe(status); return res.body; };
  const board = async (name, extra = '') => (await get(`/leaderboards?board=${name}&tournamentId=${cup.id}&pageSize=100${extra}`)).items.map((x) => [x.place, x.player.id.split('-')[0], x.value]);

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    app = createApp({ config: loadEnv({ NODE_ENV: 'test' }), logger: createRetryLogger(), prisma: db });
    const scoring = createScoringService({ prisma: db, audit: createAuditService(db) });
    const [admin, actor] = await Promise.all(['ADMIN', 'SCORING_OPERATOR'].map((role) => db.user.create({ data: { email: `${role}-${tag}@test.local`, passwordHash: 'x', displayName: role, role } })));
    teams = [];
    for (const [name, countryCode] of [['Alpha', 'AAA'], ['Bravo', 'BBB'], ['Charlie', 'CCC']]) {
      teams.push(await db.team.create({ data: { name: `${name} ${tag}`, countryCode } }));
      await db.player.createMany({ data: Array.from({ length: 11 }, (_, i) => ({ id: player(countryCode[0], i + 1), fullName: `${name} ${String(i + 1).padStart(2, '0')}`, role: 'ALL_ROUNDER', teamId: teams.at(-1).id })) });
    }
    const tournament = (name) => db.tournament.create({ data: { name: `${name} ${tag}`, format: 'T20I', status: 'ACTIVE', startDate: new Date(), endDate: new Date(), createdById: admin.id, teams: { create: teams.map((t) => ({ teamId: t.id })) } } });
    [cup, empty] = [await tournament('Cup'), await tournament('Empty')];
    const venue = await db.venue.create({ data: { name: `Ground ${tag}`, city: 'C', country: 'L' } });
    const xi = (code) => Array.from({ length: 11 }, (_, i) => player(code, i + 1));
    async function match(name, day, [a, b], innings) {
      const id = (await db.match.create({ data: {
        tournamentId: cup.id, format: 'T20I', teamAId: teams[a].id, teamBId: teams[b].id, venueId: venue.id, scheduledStart: new Date(Date.UTC(2027, 0, day)), status: 'READY', createdById: admin.id,
        toss: { create: { winnerTeamId: teams[a].id, decision: 'BAT', decidedById: admin.id } }, assignments: { create: { operatorId: actor.id, assignedById: admin.id } },
        playingXI: { create: [a, b].flatMap((t) => xi('ABC'[t]).map((playerId, i) => ({ teamId: teams[t].id, playerId, battingPosition: i + 1 }))) },
      } })).id;
      m[name] = id;
      return playMatch({ scoring, actor, matchId: id, sides: [xi('ABC'[a]), xi('ABC'[b])], innings, keyPrefix: `${name}-${tag}` });
    }
    const finish = (name, expectedVersion) => scoring.completeMatch({ actor, input: { matchId: m[name], expectedVersion } });
    await finish('won', await match('won', 1, [0, 1], [[four, six, ...TEN], [six, four, { batterRuns: 1 }]]));
    await finish('tied', await match('tied', 2, [0, 1], [[four, ...TEN], [four, ...TEN]]));
    const version = await match('rain', 3, [0, 2], [[four]]);
    await scoring.endMatchEarly({ actor, input: { matchId: m.rain, expectedVersion: version, reason: 'Rain' } });
    await match('live', 4, [0, 2], [[six]]);
  });
  afterAll(() => closeTestDb());

  it('over by over: runs, wickets and run rate add up to the scorecard', async () => {
    const { innings } = await get(`/matches/${m.won}/charts`);
    expect(innings[0]).toMatchObject({ total: 10, otherRuns: 0, overs: [
      { over: 1, runs: 10, wickets: 4, totalRuns: 10, totalWickets: 4, runRate: 10 }, { over: 2, runs: 0, wickets: 6, totalRuns: 10, totalWickets: 10, runRate: 5 },
    ] });
    // Three balls: 11 runs is a rate of 22 an over, not 11.
    expect(innings[1].overs).toEqual([{ over: 1, runs: 11, wickets: 0, totalRuns: 11, totalWickets: 0, runRate: 22 }]);
    for (const i of innings) expect(i.overs.at(-1).totalRuns + i.otherRuns).toBe((await db.scorecard.findFirst({ where: { innings: { matchId: m.won, number: i.number } } })).totalRuns);
  });

  it('standings with a tie and a no result', async () => {
    const { rows } = await get(`/tournaments/${cup.id}/points-table`);
    // Alpha: 14 runs in 40 overs, against 15 in 20.5. Bravo is the opposite.
    expect(rows.map((r) => [r.team.countryCode, r.played, r.won, r.lost, r.tied, r.noResult, r.points, r.netRunRate])).toEqual([
      ['BBB', 2, 1, 0, 1, 0, 3, 0.382], ['AAA', 3, 0, 1, 1, 1, 2, -0.382], ['CCC', 1, 0, 0, 0, 1, 1, 0],
    ]);
  });

  it('player figures, including a not out and the bowling strike rate', async () => {
    const a1 = await get(`/players/${player('A', 1)}/analytics`);
    expect(a1.batting).toEqual({ innings: 3, runs: 18, balls: 6, fours: 3, sixes: 1, notOuts: 1, highest: '10', average: 9, strikeRate: 300 });
    expect(a1.bowling).toEqual({ innings: 2, overs: '1.3', runs: 15, wickets: 5, maidens: 0, best: '5/4', average: 3, economy: 10, strikeRate: 1.8 });
    expect(a1.form.map((f) => [f.matchId, f.runs, f.notOut, f.wickets])).toEqual([[m.won, 10, false, 0], [m.tied, 4, false, 5], [m.rain, 4, true, null]]);
  });

  it('a player never out has no average, and one who never bowled has no bowling figures', async () => {
    const last = await get(`/players/${player('A', 11)}/analytics`);
    // Out for nothing twice is an average of zero. In match 1 the sixth batter was the one left at the other end.
    expect(last.batting).toMatchObject({ innings: 2, runs: 0, notOuts: 0, average: 0, highest: '0' });
    expect((await get(`/players/${player('A', 6)}/analytics`)).batting).toMatchObject({ innings: 2, notOuts: 1, highest: '0*' });
    const never = [{ runs: 30, balls: 20, fours: 1, sixes: 0, isOut: false }, { runs: 5, balls: 5, fours: 0, sixes: 0, isOut: false }];
    expect(playerFigures(never, []).batting).toMatchObject({ runs: 35, notOuts: 2, highest: '30*', average: null, strikeRate: 140 });
    expect(last.bowling).toEqual({ innings: 0, overs: '0.0', runs: 0, wickets: 0, maidens: 0, best: null, average: null, economy: null, strikeRate: null });
    const second = await get(`/players/${player('B', 2)}/analytics`);
    expect(second.bowling).toMatchObject({ wickets: 11, runs: 0, maidens: 1, average: 0, economy: 0, strikeRate: 1 });
    expect((await get(`/players/${player('C', 11)}/analytics`)).batting).toMatchObject({ innings: 0, average: null, strikeRate: null, highest: null });
    expect((await get(`/players/${player('A', 1)}/analytics?format=ODI`)).form).toEqual([]);
  });

  it('team figures and form', async () => {
    const alpha = await get(`/teams/${teams[0].id}/analytics`);
    expect(alpha.record).toEqual({ matches: 3, won: 0, lost: 1, tied: 1, noResult: 1 });
    expect(alpha.batting).toEqual({ innings: 3, runs: 18, wickets: 20, overs: '4.0', runRate: 4.5, highest: 10, lowestAllOut: 4 });
    expect(alpha.bowling).toEqual({ innings: 2, runs: 15, wickets: 10, overs: '2.2', runRate: 6.43 });
    expect(alpha.form).toEqual(['N', 'T', 'L']);
    expect(alpha.recent[0]).toMatchObject({ scored: 4, conceded: null });
    // An innings cut short is not a low total.
    const innings = (totalRuns, endReason) => ({ id: 'm', status: 'NO_RESULT', teamA: { id: 'a' }, teamB: { id: 'b', name: 'B' }, innings: [{ battingTeamId: 'a', endReason, scorecard: { totalRuns, wickets: 1, legalBalls: 6 } }] });
    expect(teamFigures('a', [innings(2, 'MATCH_ENDED'), innings(90, 'ALL_OUT')]).batting).toMatchObject({ lowestAllOut: 90, highest: 90 });
  });

  it('team comparison', async () => {
    const result = await get(`/compare-teams?a=${teams[0].id}&b=${teams[1].id}`);
    expect(result.headToHead).toEqual({ matches: 2, wonByFirst: 0, wonBySecond: 1, tied: 1, noResult: 0 });
    expect(result.teams.map((t) => t.record.won)).toEqual([0, 1]);
    await get(`/compare-teams?a=${teams[0].id}&b=${teams[0].id}`, 422);
    await get(`/compare-teams?a=${teams[0].id}&b=none`, 404);
  });

  it('leaderboards: order, shared places, minimums, filters and pages', async () => {
    expect(await board('runs')).toEqual([[1, 'A01', 18], [2, 'B01', 15]]);
    expect(await board('sixes')).toEqual([[1, 'A01', 1], [1, 'B01', 1]]);
    expect(await board('fours')).toEqual([[1, 'A01', 3], [2, 'B01', 2]]);
    expect(await board('highest')).toEqual([[1, 'B01', 11], [2, 'A01', 10]]);
    expect(await board('wickets')).toEqual([[1, 'B02', 11], [2, 'B01', 9], [3, 'A01', 5], [3, 'A02', 5]]);
    // Bravo 2: 0 runs. Alpha 2: 0 runs. Bravo 1: 14 runs for 9. Alpha 1: 15 for 5. Lowest is best.
    expect(await board('bowlingAverage')).toEqual([[1, 'A02', 0], [1, 'B02', 0], [3, 'B01', 1.56], [4, 'A01', 3]]);
    // Bravo 1: 15 runs, out once. Alpha 1: 18 runs, out twice; the not out innings adds runs but no dismissal.
    expect((await board('average')).slice(0, 2)).toEqual([[1, 'B01', 15], [2, 'A01', 9]]);
    // Nobody has faced 20 balls or bowled 24.
    expect([await board('strikeRate'), await board('economy')]).toEqual([[], []]);
    expect(await board('runs', '&format=ODI')).toEqual([]);
    const second = await get(`/leaderboards?board=wickets&tournamentId=${cup.id}&page=2&pageSize=3`);
    expect(second).toMatchObject({ total: 4, totalPages: 2, items: [{ place: 3, player: { id: player('A', 2) } }] });
    expect((await get(`/leaderboards?tournamentId=${empty.id}`))).toMatchObject({ items: [], total: 0 });
    await get('/leaderboards?board=secret', 422);
    await get('/leaderboards?tournamentId=none', 404);
  });

  it('an empty tournament has standings of zero', async () => {
    expect((await get(`/tournaments/${empty.id}/points-table`)).rows.map((r) => [r.played, r.points, r.netRunRate])).toEqual([[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
  });
});
