import { createServer } from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createRealtime } from '../src/realtime/index.js';
import { createAuditService } from '../src/services/audit.service.js';
import { createMatchNotifications } from '../src/services/matchNotifications.service.js';
import { createScoringService } from '../src/services/scoring.service.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { createRetryLogger } from './helpers/retryLogger.js';
import { playMatch } from './helpers/playMatch.js';
import { BOWLED } from './helpers/scoring.js';

// Phase 13 notifications from real scoring against real PostgreSQL. The full match, worked out by hand:
//   Alpha: player 1 hits six sixes (36). Player 2 takes a single, player 1 hits four more (60, passing 50 at the tenth ball),
//   one wicket. In the third over Bravo's first bowler takes five wickets, the fifth with the last ball, and there is a
//   run-out, which is not the bowler's. Three more wickets: 61 all out in 3.3 overs. Bravo: eleven sixes, 66/0, a win by 10 wickets. Nobody in Bravo reaches 50.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
const describeDb = testUrl ? (name, fn) => describe(name, fn, 60_000) : describe.skip;

const SIX = { batterRuns: 6, isBoundary: true };
const six = (n) => Array(n).fill(SIX);
const out = (n) => Array(n).fill(BOWLED);

describeDb('Phase 13 match notifications against PostgreSQL', () => {
  const tag = `p13${Date.now()}`;
  let db;
  let scoring;
  let admin;
  let actor;
  let teams;
  let venue;
  let n = 0;
  const player = (code, i) => `${code}${String(i).padStart(2, '0')}-${tag}`;
  const RUN_OUT = { dismissalType: 'RUN_OUT', out: 'striker', fielderId: player('B', 3), crossings: 0 };
  const ALPHA = [...six(6), { batterRuns: 1 }, ...six(4), BOWLED, BOWLED, RUN_OUT, ...out(4), ...out(3)];
  const xi = (code) => Array.from({ length: 11 }, (_, i) => player(code, i + 1));
  const user = (role, data = {}) => { n += 1; return db.user.create({ data: { email: `${role}${n}-${tag}@test.local`, passwordHash: 'x', displayName: role, role, ...data } }); };
  const team = (i) => ({ targetType: 'TEAM', teamId: teams[i].id });
  const star = (code, i) => ({ targetType: 'PLAYER', playerId: player(code, i) });

  /** A follower with these favorites, and any preferences that differ from the defaults. */
  async function fan(favorites, preferences, data) {
    return (await user('USER', { ...data, favorites: { create: favorites }, ...(preferences ? { notificationPreference: { create: preferences } } : {}) })).id;
  }
  async function newMatch() {
    n += 1;
    const cup = await db.tournament.create({ data: { name: `Cup ${n} ${tag}`, format: 'T20I', status: 'ACTIVE', startDate: new Date(), endDate: new Date(), createdById: admin.id } });
    const match = await db.match.create({ data: {
      tournamentId: cup.id, format: 'T20I', teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id, scheduledStart: new Date(), status: 'READY', createdById: admin.id,
      toss: { create: { winnerTeamId: teams[0].id, decision: 'BAT', decidedById: admin.id } }, assignments: { create: { operatorId: actor.id, assignedById: admin.id } },
      playingXI: { create: ['A', 'B'].flatMap((code, t) => xi(code).map((playerId, i) => ({ teamId: teams[t].id, playerId, battingPosition: i + 1 }))) },
    } });
    return { id: match.id, cup: { targetType: 'TOURNAMENT', tournamentId: cup.id } };
  }
  const play = (matchId, innings, service = scoring) => playMatch({ scoring: service, actor, matchId, sides: [xi('A'), xi('B')], innings, keyPrefix: `${matchId}-${tag}` });
  async function finish(matchId, innings = [ALPHA, six(11)]) {
    await scoring.completeMatch({ actor, input: { matchId, expectedVersion: await play(matchId, innings) } });
  }
  /** Runs the service until nothing is waiting. */
  async function send(options = {}) {
    const service = createMatchNotifications({ prisma: db, logger: createRetryLogger(), ...options });
    let result;
    do { result = await service.step(); } while (result.more);
    return result;
  }
  const told = async (userId, matchId) => (await db.notification.findMany({ where: { userId, matchId } })).map((x) => x.type).sort();
  const pending = (matchId) => db.outboxEvent.count({ where: { matchId, notifiedAt: null } });
  const count = (matchId) => db.notification.count({ where: { matchId } });

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    // Leftovers from other suites on this database are not this suite's news.
    await db.outboxEvent.updateMany({ where: { notifiedAt: null }, data: { notifiedAt: new Date() } });
    scoring = createScoringService({ prisma: db, audit: createAuditService(db) });
    [admin, actor] = [await user('ADMIN'), await user('SCORING_OPERATOR')];
    teams = [];
    for (const [name, countryCode] of [['Alpha', 'AAA'], ['Bravo', 'BBB'], ['Charlie', 'CCC']]) {
      teams.push(await db.team.create({ data: { name: `${name} ${tag}`, countryCode } }));
      await db.player.createMany({ data: Array.from({ length: 12 }, (_, i) => ({ id: player(countryCode[0], i + 1), fullName: `${name} ${i + 1}`, role: 'ALL_ROUNDER', teamId: teams.at(-1).id })) });
    }
    venue = await db.venue.create({ data: { name: `Ground ${tag}`, city: 'C', country: 'L' } });
  });
  afterAll(() => closeTestDb());

  it('a whole match: each follower gets exactly the news they asked for, once', async () => {
    const m = await newMatch();
    const START = 'MATCH_STARTED';
    const RESULT = 'MATCH_RESULT';
    const STAR = 'PLAYER_MILESTONE';
    const people = {
      team: [await fan([team(0)]), [RESULT, START]],
      batter: [await fan([star('A', 1)]), [RESULT, START, STAR]],
      bowler: [await fan([star('B', 1)]), [RESULT, START, STAR]],
      teamMate: [await fan([star('A', 2)]), [RESULT, START]],
      everything: [await fan([m.cup], { liveRelevant: true }), ['INNINGS_BREAK', RESULT, START, STAR, STAR]],
      threeWays: [await fan([team(0), team(1), star('A', 1), m.cup]), [RESULT, START, STAR]],
      onlyMilestones: [await fan([star('A', 1)], { matchStart: false, matchResult: false }), [STAR]],
      noStartOrResult: [await fan([team(0)], { matchStart: false, matchResult: false }), []],
      teamNewsOff: [await fan([team(0)], { favoriteTeam: false, liveRelevant: true }), []],
      playerNewsOff: [await fan([star('A', 1)], { favoritePlayer: false, liveRelevant: true }), []],
      otherTeam: [await fan([team(2)], { liveRelevant: true }), []],
      notPlaying: [await fan([star('A', 12)], { liveRelevant: true }), []],
      suspended: [await fan([team(0)], null, { status: 'SUSPENDED' }), []],
      followsNothing: [await fan([], { liveRelevant: true }), []],
    };
    await finish(m.id);
    expect(await send()).toMatchObject({ failed: false });
    for (const [name, [id, expected]] of Object.entries(people)) expect(await told(id, m.id), name).toEqual(expected);
    expect(await pending(m.id)).toBe(0);

    const texts = Object.fromEntries((await db.notification.findMany({ where: { userId: people.everything[0] }, orderBy: { title: 'asc' } })).map((x) => [x.title, x.body]));
    const fixture = `Alpha ${tag} v Bravo ${tag}`;
    expect(Object.keys(texts)).toHaveLength(5);
    expect(texts[`Result: ${fixture}`]).toBe(`Bravo ${tag} won by 10 wickets.`);
    expect(texts[`Innings break: ${fixture}`]).toBe(`Alpha ${tag} made 61/10 in 3.3 overs.`);
    expect(texts).toHaveProperty(`${fixture} has started`);
    expect(texts).toHaveProperty('Alpha 1 reached 50 runs');
    expect(texts).toHaveProperty('Bravo 1 has taken 5 wickets');

    // The same events again, from two servers at once: nobody is told twice, and what was read stays read.
    await db.notification.updateMany({ where: { matchId: m.id }, data: { readAt: new Date() } });
    const before = await count(m.id);
    await db.outboxEvent.updateMany({ where: { matchId: m.id }, data: { notifiedAt: null } });
    await Promise.all([send(), send()]);
    expect([await count(m.id), await pending(m.id), await db.notification.count({ where: { matchId: m.id, readAt: null } })]).toEqual([before, 0, 0]);
  });

  it('sent ball by ball, a milestone comes at once and only once', async () => {
    const m = await newMatch();
    const [batter, bowler] = [await fan([star('A', 1)], { matchStart: false }), await fan([star('B', 1)], { matchStart: false })];
    const seen = [];
    const ballByBall = { ...scoring, recordDelivery: async (command) => {
      const saved = await scoring.recordDelivery(command);
      await send();
      seen.push([(await told(batter, m.id)).length, (await told(bowler, m.id)).length]);
      return saved;
    } };
    await play(m.id, [ALPHA], ballByBall);
    // 50 is passed at ball 10. The bowler's fifth wicket is ball 18, after a run-out at ball 14.
    expect(seen.map(([a]) => a)).toEqual([...Array(9).fill(0), ...Array(12).fill(1)]);
    expect(seen.map(([, b]) => b)).toEqual([...Array(17).fill(0), ...Array(4).fill(1)]);
  });

  it('a milestone counts corrected balls once, and comes at the ball that passes it', async () => {
    const m = await newMatch();
    const follower = await fan([star('A', 1)], { matchStart: false });
    // 48 for player 1, then the first six becomes a four: 46.
    await play(m.id, [[...six(6), { batterRuns: 1 }, ...six(2)]]);
    const innings = await db.innings.findFirst({ where: { matchId: m.id }, include: { deliveries: { orderBy: { sequence: 'asc' } } } });
    const [first] = innings.deliveries;
    const base = { matchId: m.id, inningsId: innings.id };
    const same = { batterId: first.batterId, nonStrikerId: first.nonStrikerId, bowlerId: first.bowlerId };
    const fixed = await scoring.correctDeliveries({ actor, input: { ...base, idempotencyKey: `fix-${m.id}`, expectedVersion: innings.version, reason: 'It was a four', corrections: [{ action: 'REPLACE', deliveryId: first.id, event: { ...same, batterRuns: 4, isBoundary: true } }] } });
    await send();
    expect(await told(follower, m.id)).toEqual([]);
    const last = innings.deliveries.at(-1);
    await scoring.recordDelivery({ actor, input: { ...base, idempotencyKey: `next-${m.id}`, expectedVersion: fixed.innings.version, event: { batterId: last.batterId, nonStrikerId: last.nonStrikerId, bowlerId: last.bowlerId, ...SIX } } });
    await send();
    expect(await told(follower, m.id)).toEqual(['PLAYER_MILESTONE']);
  });

  it('a failure loses nothing, repeats nothing, and does not hold up other matches', async () => {
    const [bad, good] = [await newMatch(), await newMatch()];
    const follower = await fan([team(0)]);
    await finish(bad.id);
    await finish(good.id);
    const failing = (model, method, when) => new Proxy(db, { get: (t, p) => (p !== model ? t[p] : new Proxy(t[p], { get: (x, q) => (q !== method ? x[q] : async (args) => { if (when(args)) throw new Error('broken'); return x[q](args); }) })) });
    // Nothing can be saved for one match. It has more events than fit in a batch, whichever match comes first.
    expect(await send({ prisma: failing('notification', 'createMany', (a) => a.data[0].matchId === bad.id), batchSize: 5 })).toMatchObject({ failed: true });
    expect([await told(follower, good.id), await pending(good.id)]).toEqual([['MATCH_RESULT', 'MATCH_STARTED'], 0]);
    expect(await told(follower, bad.id)).toEqual([]);
    // The notifications are saved, but the server stops before it can note that.
    const events = await pending(bad.id);
    await send({ prisma: failing('outboxEvent', 'updateMany', () => true) });
    expect([await told(follower, bad.id), await pending(bad.id)]).toEqual([['MATCH_STARTED'], events]);
    await send();
    expect([await told(follower, bad.id), await pending(bad.id)]).toEqual([['MATCH_RESULT', 'MATCH_STARTED'], 0]);
  });

  it('after a long outage only the result is still sent', async () => {
    const m = await newMatch();
    const follower = await fan([star('A', 1), m.cup], { liveRelevant: true });
    await finish(m.id);
    await send({ now: () => new Date(Date.now() + 2 * 3_600_000) });
    expect(await told(follower, m.id)).toEqual(['MATCH_RESULT']);
  });

  it('a match abandoned before the first ball has a result and no start', async () => {
    const m = await newMatch();
    const follower = await fan([m.cup]);
    await scoring.endMatchEarly({ actor, input: { matchId: m.id, expectedVersion: 0, reason: 'Rain' } });
    await send();
    expect(await db.notification.findMany({ where: { userId: follower } })).toMatchObject([{ type: 'MATCH_RESULT', body: 'Match abandoned without a ball bowled.' }]);
  });

  it('the running server sends them by itself, without Redis', async () => {
    const m = await newMatch();
    const follower = await fan([m.cup]);
    const config = loadEnv({ NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET });
    const logger = createRetryLogger();
    const app = createApp({ config, logger, prisma: db });
    const realtime = createRealtime({ server: createServer(app), config, auth: app.locals.auth, prisma: db, redis: null, logger, options: { notifier: { sweepMs: 600_000 } } });
    realtime.start();
    try {
      const live = createScoringService({ prisma: db, audit: createAuditService(db), onSaved: () => realtime.scoreSaved() });
      await new Promise((r) => { setTimeout(r, 200); }); // The start-up pass is over, so only the score can wake it.
      await live.startInnings({ actor, input: { matchId: m.id, expectedVersion: 0, strikerId: player('A', 1), nonStrikerId: player('A', 2), bowlerId: player('B', 1) } });
      await expect.poll(() => told(follower, m.id), { timeout: 5000 }).toEqual(['MATCH_STARTED']);
    } finally {
      await realtime.stop();
    }
  });
});
