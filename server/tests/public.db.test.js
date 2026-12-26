import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createAuditService } from '../src/services/audit.service.js';
import { createScoringService } from '../src/services/scoring.service.js';
import { applyEvent, createInnings } from '../src/scoring/engine.js';
import { FORMAT_RULES } from '../src/scoring/rules.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { createRetryLogger } from './helpers/retryLogger.js';
import { BOWLED, WIDE, complete } from './helpers/scoring.js';

// Phase 9 public API against real PostgreSQL. Matches are played through the scoring service; expected figures are worked
// out by hand. Runs ONLY with TEST_DATABASE_URL set.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
const describeDb = testUrl ? (name, fn) => describe(name, fn, 60_000) : describe.skip;

describeDb('Phase 9 public API against PostgreSQL', () => {
  const tag = `p9${Date.now()}`;
  const four = { batterRuns: 4, isBoundary: true };
  const TEN = Array(10).fill(BOWLED);
  let db;
  let app;
  let scoring;
  let cup;
  let teams;
  let n = 0;
  const m = {};
  const get = async (path, status = 200) => {
    const res = await request(app).get(`/api/public${path}`);
    expect(res.status, `${path} ${JSON.stringify(res.body).slice(0, 200)}`).toBe(status);
    return res.body;
  };

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    app = createApp({ config: loadEnv({ NODE_ENV: 'test' }), logger: createRetryLogger(), prisma: db });
    scoring = createScoringService({ prisma: db, audit: createAuditService(db) });
    const user = (role) => db.user.create({ data: { email: `${role}-${tag}@test.local`, passwordHash: 'secret-hash', displayName: role, role } });
    const [admin, operator] = [await user('ADMIN'), await user('SCORING_OPERATOR')];
    teams = [];
    for (const [name, countryCode] of [['Alpha', 'AAA'], ['Bravo', 'BBB'], ['Charlie', 'CCC']]) {
      const team = await db.team.create({ data: { name: `${name} ${tag}`, countryCode } });
      await db.player.createMany({ data: Array.from({ length: 11 }, (_, i) => ({ id: `${countryCode}${String(i + 1).padStart(2, '0')}-${tag}`, fullName: `${name} ${i + 1} ${tag}`, role: 'BATTER', teamId: team.id })) });
      teams.push(team);
    }
    cup = await db.tournament.create({ data: { name: `Cup ${tag}`, format: 'T20I', status: 'ACTIVE', startDate: new Date(), endDate: new Date(), createdById: admin.id, teams: { create: teams.map((t) => ({ teamId: t.id })) } } });
    m.hiddenCup = await db.tournament.create({ data: { name: `Hidden ${tag}`, format: 'ODI', status: 'INACTIVE', startDate: new Date(), endDate: new Date(), createdById: admin.id } });
    const venue = await db.venue.create({ data: { name: `Ground ${tag}`, city: 'City', country: 'Land' } });
    const xi = (team) => Array.from({ length: 11 }, (_, i) => `${team.countryCode}${String(i + 1).padStart(2, '0')}-${tag}`);

    async function create(a, b, day, status = 'READY') {
      const match = await db.match.create({ data: { tournamentId: cup.id, format: 'T20I', teamAId: a.id, teamBId: b.id, venueId: venue.id, scheduledStart: new Date(Date.UTC(2027, 0, day)), status, createdById: admin.id } });
      if (status !== 'READY') return match.id;
      await db.playingXIEntry.createMany({ data: [a, b].flatMap((t) => xi(t).map((playerId, i) => ({ matchId: match.id, teamId: t.id, playerId, battingPosition: i + 1 }))) });
      await db.toss.create({ data: { matchId: match.id, winnerTeamId: a.id, decision: 'BAT', decidedById: admin.id } });
      await db.matchAssignment.create({ data: { matchId: match.id, operatorId: operator.id, assignedById: admin.id } });
      return match.id;
    }
    const actor = { id: operator.id };
    /** Plays the innings given as lists of events; every innings but the last is completed. */
    async function play(matchId, [a, b], ...inningsEvents) {
      let version = 0;
      let last;
      for (const [i, events] of inningsEvents.entries()) {
        const [batting, bowling] = i === 0 ? [xi(a), xi(b)] : [xi(b), xi(a)];
        const started = await scoring.startInnings({ actor, input: { matchId, expectedVersion: version, strikerId: batting[0], nonStrikerId: batting[1], bowlerId: bowling[0] } });
        let { innings } = started;
        version = started.matchVersion;
        let state = createInnings({ rules: FORMAT_RULES.T20I, battingXI: batting, bowlingXI: bowling, target: innings.target });
        for (const e of events) {
          const event = complete(state, e);
          last = await scoring.recordDelivery({ actor, input: { matchId, inningsId: innings.inningsId, idempotencyKey: `key-${tag}-${n += 1}`, expectedVersion: innings.version, event } });
          ({ innings, matchVersion: version } = last);
          state = applyEvent(state, event);
        }
        if (i < inningsEvents.length - 1) ({ matchVersion: version } = await scoring.completeInnings({ actor, input: { matchId, inningsId: innings.inningsId, expectedVersion: innings.version } }));
      }
      return { version, last };
    }
    const [A, B, C] = teams;
    // Alpha 4 all out; Bravo 5/0 in two balls: Bravo win by 10 wickets.
    m.won = await create(A, B, 1);
    const { version } = await play(m.won, [A, B], [four, ...TEN], [four, { batterRuns: 1 }]);
    await scoring.completeMatch({ actor, input: { matchId: m.won, expectedVersion: version } });
    // Rain: no result.
    m.rain = await create(B, C, 2);
    const rain = await play(m.rain, [B, C], [four]);
    await scoring.endMatchEarly({ actor, input: { matchId: m.rain, expectedVersion: rain.version, reason: 'Rain' } });
    m.live = await create(A, C, 3);
    m.play = await play(m.live, [A, C], [four, WIDE, { batterRuns: 1 }]);
    m.actor = actor;
    m.soon = await create(B, A, 5, 'SCHEDULED');
    m.later = await create(C, A, 9, 'SCHEDULED');
  });
  afterAll(() => closeTestDb());

  it('match lists: live, upcoming (soonest first) and completed (newest first)', async () => {
    const ids = async (group) => (await get(`/matches?group=${group}&pageSize=100`)).items.filter((x) => x.tournament.id === cup.id).map((x) => x.id);
    expect(await ids('live')).toEqual([m.live]);
    expect(await ids('upcoming')).toEqual([m.soon, m.later]);
    expect(await ids('completed')).toEqual([m.rain, m.won]);
    const live = (await get('/matches?group=live&pageSize=100')).items.find((x) => x.id === m.live);
    expect(live).toMatchObject({ group: 'live', innings: [{ scorecard: { totalRuns: 6, wickets: 0, legalBalls: 2 } }] });
    const first = await get('/matches?pageSize=1');
    expect(first.items).toHaveLength(1);
    expect(first.totalPages).toBe(first.total);
    await get('/matches?group=secret', 422);
    await get('/matches?pageSize=5000', 422);
  });

  it('match details come from the stored history, with ordered commentary and nothing internal', async () => {
    const match = await get(`/matches/${m.live}`);
    expect(match).toMatchObject({ status: 'LIVE', version: 4, innings: [{ total: 6, overs: '0.2', extras: { wides: 1 }, batters: [{ runs: 5, balls: 2 }, { runs: 0 }] }] });
    const name = (team, i) => `${team} ${i} ${tag}`;
    expect(match.innings[0].commentary.map((c) => [c.over, c.label, c.text])).toEqual([
      ['0.2', '1', `${name('Charlie', 1)} to ${name('Alpha', 1)}: 1 run`], ['0.2', '1wd', `${name('Charlie', 1)} to ${name('Alpha', 1)}: wide`], ['0.1', '4', `${name('Charlie', 1)} to ${name('Alpha', 1)}: FOUR`],
    ]);
    const scorecard = await db.scorecard.findUnique({ where: { inningsId: match.innings[0].inningsId } });
    expect(scorecard.totalRuns).toBe(match.innings[0].total);
    for (const word of ['next', 'readiness', 'scoredById', 'idempotencyKey', 'createdById', 'operator', 'passwordHash', '@test.local']) expect(JSON.stringify(match)).not.toContain(word);
  });

  it('a correction shows at once: the kept view is dropped, and the ball appears once', async () => {
    const { last } = m.play;
    const { event } = { event: { batterId: last.delivery.batterId, nonStrikerId: last.delivery.nonStrikerId, bowlerId: last.delivery.bowlerId, batterRuns: 3 } };
    await scoring.correctDeliveries({ actor: m.actor, input: { matchId: m.live, inningsId: last.innings.inningsId, idempotencyKey: `fix-${tag}`, expectedVersion: last.innings.version, reason: 'They ran three', corrections: [{ action: 'REPLACE', deliveryId: last.delivery.id, event }] } });
    const match = await get(`/matches/${m.live}`);
    expect(match.innings[0]).toMatchObject({ total: 8 });
    expect(match.innings[0].commentary.map((c) => c.label)).toEqual(['3', '1wd', '4']);
    expect(JSON.stringify(match)).not.toContain('They ran three');
  });

  it('points table: two for a win, one for no result, and a side bowled out counted for all 20 overs', async () => {
    const { rows, tournament } = await get(`/tournaments/${cup.id}/points-table`);
    expect(tournament.name).toBe(cup.name);
    // Alpha: 4 runs in 20 overs = 0.2. Bravo: 5 runs in 2 balls = 15 an over. The rained-off match has no run rate.
    expect(rows.map((r) => [r.team.name.split(' ')[0], r.played, r.won, r.lost, r.noResult, r.points, r.netRunRate])).toEqual([
      ['Bravo', 2, 1, 0, 1, 3, 14.8], ['Charlie', 1, 0, 0, 1, 1, 0], ['Alpha', 1, 0, 1, 0, 0, -14.8],
    ]);
  });

  it('tournament, team and player pages', async () => {
    const tournament = await get(`/tournaments/${cup.id}`);
    expect(tournament.teams).toHaveLength(3);
    expect(tournament.matches.completed.map((x) => x.id)).toEqual([m.rain, m.won]);
    const listed = (await get('/tournaments?pageSize=100')).items.map((t) => t.id);
    expect([listed.includes(cup.id), listed.includes(m.hiddenCup.id)]).toEqual([true, false]);

    const bravo = await get(`/teams/${teams[1].id}`);
    expect(bravo).toMatchObject({ record: { played: 1, won: 1, lost: 0, tied: 0 }, matches: { upcoming: [{ id: m.soon }] } });
    expect(bravo.players).toHaveLength(11);
    expect((await get(`/teams?search=${encodeURIComponent(`bravo ${tag}`)}`)).items).toHaveLength(1);

    // Bravo 1: 5 not out off 2 in the win and 4 not out off 1 in the rain, and the first over of the Alpha innings: a four and five wickets.
    const player = await get(`/players/BBB01-${tag}`);
    expect(player.statistics).toEqual([{
      format: 'T20I', matches: 2,
      batting: { innings: 2, runs: 9, balls: 3, fours: 2, sixes: 0, notOuts: 2, highest: '5*', average: null, strikeRate: 300 },
      bowling: { innings: 1, overs: '1.0', runs: 4, wickets: 5, maidens: 0, best: '5/4', average: 0.8, economy: 4, strikeRate: 1.2 },
    }]);
    // Charlie 1 has only bowled in a match that is still live, so nothing is counted from it.
    expect((await get(`/players/CCC01-${tag}`)).statistics).toMatchObject([{ matches: 1, bowling: { innings: 1, runs: 4 } }]);
    expect((await get(`/players?search=${encodeURIComponent(`Bravo 1 ${tag}`)}`)).items).toHaveLength(1);
  });

  it('home page data', async () => {
    const home = await get('/home');
    expect(home.live.map((x) => x.id)).toContain(m.live);
    expect(home.statistics.matches).toBeGreaterThanOrEqual(1);
    expect(home.batters[0].runs).toBeGreaterThanOrEqual(home.batters.at(-1).runs);
  });

  it('unknown, hidden and empty resources, and no way to write', async () => {
    for (const [path, code] of [['/matches/none', 'MATCH'], ['/tournaments/none', 'TOURNAMENT'], [`/tournaments/${m.hiddenCup.id}`, 'TOURNAMENT'], [`/tournaments/${m.hiddenCup.id}/points-table`, 'TOURNAMENT'], ['/teams/none', 'TEAM'], ['/players/none', 'PLAYER']]) {
      expect((await get(path, 404)).error.code).toBe(`${code}_NOT_FOUND`);
    }
    expect(await get('/teams?search=nobody-at-all')).toMatchObject({ items: [], total: 0, totalPages: 0 });
    expect(await get(`/matches/${m.later}`)).toMatchObject({ status: 'SCHEDULED', innings: [], toss: null });
    // A match that has not started is never kept, so a toss recorded now shows at once.
    await db.toss.create({ data: { matchId: m.later, winnerTeamId: teams[0].id, decision: 'BOWL', decidedById: m.actor.id } });
    expect((await get(`/matches/${m.later}`)).toss).toMatchObject({ decision: 'BOWL' });
    for (const method of ['post', 'put', 'patch', 'delete']) expect((await request(app)[method](`/api/public/matches/${m.live}`).send({})).status).toBe(404);
  });
});
