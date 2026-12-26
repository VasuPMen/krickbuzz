import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPasswordService } from '../src/security/password.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { createRetryLogger } from './helpers/retryLogger.js';

// Phase 7 operator API over HTTP against the real PostgreSQL schema. The match is set up through the Admin API, so this
// also covers the hand-over from Admin to Scoring Operator. Runs ONLY with TEST_DATABASE_URL set.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) {
  throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
}
const describeDb = testUrl ? (name, fn) => describe(name, fn, 120_000) : describe.skip;

describeDb('Phase 7 operator API against PostgreSQL', () => {
  const PASSWORD = 'correct-horse-battery';
  const tag = `p7${Date.now()}`;
  let db;
  let app;
  let admin;
  let n = 0;
  const key = () => `key-${tag}-${(n += 1)}`;
  const as = (who, method, path, body) => {
    const req = request(app)[method](`/api${path}`).set({ Authorization: `Bearer ${who.token}` });
    return body === undefined ? req : req.send(body);
  };
  async function signIn(email) {
    const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD }).expect(200);
    return { token: res.body.accessToken, id: res.body.user.id, email };
  }
  async function account(role) {
    n += 1;
    const email = `${role.toLowerCase()}${n}-${tag}@test.local`;
    const passwordHash = await createPasswordService({ rounds: 10 }).hash(PASSWORD);
    await db.user.create({ data: { email, passwordHash, displayName: role, role, createdById: role === 'SCORING_OPERATOR' ? admin.id : null } });
    return signIn(email);
  }

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    app = createApp({
      config: loadEnv({
        NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET, BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000',
      }),
      logger: createRetryLogger(), prisma: db,
    });
    admin = await account('ADMIN');
  });
  afterAll(() => closeTestDb());

  /** A match configured by the Admin and assigned to a new operator. Team A bats first. */
  async function fixture({ ready = true } = {}) {
    n += 1;
    const label = `${n} ${tag}`;
    const post = async (path, body, status = 201) => (await as(admin, 'post', `/admin${path}`, body).expect(status)).body;
    const operator = await account('SCORING_OPERATOR');
    const tournament = await post('/tournaments', { name: `Cup ${label}`, format: 'T20I', startDate: '2027-01-01', endDate: '2027-02-01' });
    const venue = await post('/venues', { name: `Ground ${label}`, city: 'City', country: 'Land' });
    const teams = [];
    const xi = [];
    for (const [name, countryCode] of [['Alpha', 'AAA'], ['Bravo', 'BBB']]) {
      const team = await post('/teams', { name: `${name} ${label}`, countryCode });
      await post(`/tournaments/${tournament.id}/teams`, { teamId: team.id });
      const squad = await post('/squads', { tournamentId: tournament.id, teamId: team.id });
      const ids = [];
      for (let i = 1; i <= 11; i += 1) {
        const player = await post('/players', { fullName: `${name} ${i}`, role: 'BATTER', teamId: team.id });
        await post(`/squads/${squad.id}/players`, { playerId: player.id });
        ids.push(player.id);
      }
      teams.push(team);
      xi.push(ids);
    }
    const match = await post('/matches', { tournamentId: tournament.id, teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id, scheduledStart: '2027-01-02T10:00:00Z' });
    await post(`/matches/${match.id}/operator`, { operatorId: operator.id });
    const base = `/scoring/matches/${match.id}`;
    const s = {
      match, teams, xi, operator, base,
      async configure() {
        for (const i of [0, 1]) await as(admin, 'put', `/admin/matches/${match.id}/playing-xi`, { teamId: teams[i].id, playerIds: xi[i] }).expect(200);
        await as(admin, 'put', `/admin/matches/${match.id}/toss`, { winnerTeamId: teams[0].id, decision: 'BAT' }).expect(200);
        await as(admin, 'post', `/admin/matches/${match.id}/ready`).expect(200);
      },
      view: async () => (await as(operator, 'get', base).expect(200)).body,
      start: async (batting = 0) => as(operator, 'post', `${base}/innings`, {
        expectedVersion: (await s.view()).version, strikerId: xi[batting][0], nonStrikerId: xi[batting][1], bowlerId: xi[1 - batting][0],
      }),
      /** Fills in the players the server says come next, as the screen does. */
      async command(event = {}) {
        const view = await s.view();
        const innings = view.innings.at(-1);
        const waiting = [...(view.next?.batters ?? [])];
        const filled = {
          batterId: innings.strikerId ?? waiting.shift(), nonStrikerId: innings.nonStrikerId ?? waiting.shift(),
          bowlerId: view.next?.newOver ? view.next.bowlers[0] : innings.currentBowlerId, ...event,
        };
        if (filled.dismissalType && !filled.dismissedPlayerId) filled.dismissedPlayerId = filled.batterId;
        return { path: `${base}/innings/${innings.inningsId}`, body: { idempotencyKey: key(), expectedVersion: innings.version, event: filled } };
      },
      async ball(event) {
        const { path, body } = await s.command(event);
        return { ...(await as(operator, 'post', `${path}/deliveries`, body).expect(201)).body, sent: body, path };
      },
      async endInnings() {
        const innings = (await s.view()).innings.at(-1);
        return as(operator, 'post', `${base}/innings/${innings.inningsId}/complete`, { expectedVersion: innings.version });
      },
    };
    if (ready) await s.configure();
    return s;
  }
  const allOut = async (s) => { for (let i = 0; i < 10; i += 1) await s.ball({ dismissalType: 'BOWLED' }); };
  const four = { batterRuns: 4, isBoundary: true };

  it('an operator sees assigned matches only', async () => {
    const [a, b] = [await fixture(), await fixture()];
    const { items } = (await as(a.operator, 'get', '/scoring/matches').expect(200)).body;
    expect(items.map((m) => m.id)).toEqual([a.match.id]);
    expect(items[0]).toMatchObject({ status: 'READY', teamA: { name: a.teams[0].name }, innings: [] });
    for (const path of [b.base, `${b.base}/readiness`, `${b.base}/innings/x/history`, '/scoring/matches/no-such-match']) {
      expect((await as(a.operator, 'get', path)).body.error, path).toMatchObject({ code: 'FORBIDDEN', message: 'You are not assigned to score this match' });
    }
    expect(await db.auditLog.count({ where: { actorId: a.operator.id, result: 'DENIED', targetId: b.match.id } })).toBe(3);
  });

  it('only a signed-in Scoring Operator can use the scoring API', async () => {
    const s = await fixture();
    expect((await request(app).get(`/api${s.base}`)).status).toBe(401);
    // The list belongs to no match, so only the role check can refuse it.
    for (const who of [await account('USER'), await account('SUPER_ADMIN'), admin]) {
      for (const path of ['/scoring/matches', s.base]) expect((await as(who, 'get', path)).status, `${who.email} ${path}`).toBe(403);
    }
    expect((await as(s.operator, 'get', '/admin/overview')).status).toBe(403);
  });

  it('readiness lists what is missing, and nothing can be scored before the match starts', async () => {
    const s = await fixture({ ready: false });
    expect((await as(s.operator, 'get', `${s.base}/readiness`).expect(200)).body).toEqual({ ready: false, checks: { playingXI: false, toss: false, markedReady: false } });
    expect((await s.start()).body.error.code).toBe('INNINGS_CANNOT_START');
    await s.configure();
    expect(await s.view()).toMatchObject({ readiness: { ready: true }, startNext: { number: 1, battingTeamId: s.teams[0].id }, innings: [], next: null });
    const early = await as(s.operator, 'post', `${s.base}/innings/none/deliveries`, {
      idempotencyKey: key(), expectedVersion: 0, event: { batterId: s.xi[0][0], nonStrikerId: s.xi[0][1], bowlerId: s.xi[1][0] },
    });
    expect(early.status).toBe(404);
    expect(await db.innings.count({ where: { matchId: s.match.id } })).toBe(0);
  });

  it('starting needs two different batters and a bowler from the right sides', async () => {
    const s = await fixture();
    const { version } = await s.view();
    const good = { expectedVersion: version, strikerId: s.xi[0][0], nonStrikerId: s.xi[0][1], bowlerId: s.xi[1][0] };
    for (const bad of [{ nonStrikerId: good.strikerId }, { bowlerId: s.xi[0][5] }, { strikerId: s.xi[1][3] }]) {
      const res = await as(s.operator, 'post', `${s.base}/innings`, { ...good, ...bad });
      expect([res.status, res.body.error.code]).toEqual([422, 'INVALID_OPENERS']);
    }
    expect((await as(s.operator, 'post', `${s.base}/innings`, { expectedVersion: version })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await as(s.operator, 'post', `${s.base}/innings`, good)).status).toBe(201);
  });

  it('a delivery updates the database and the screen; a bad one changes neither', async () => {
    const s = await fixture();
    await s.start();
    const saved = await s.ball(four);
    expect(saved.innings).toMatchObject({ total: 4, version: 1 });
    expect(await db.scorecard.findUnique({ where: { inningsId: saved.innings.inningsId } })).toMatchObject({ totalRuns: 4, legalBalls: 1 });
    const { path, body } = await s.command({ extraType: 'WIDE' });
    expect((await as(s.operator, 'post', `${path}/deliveries`, body)).body.error).toMatchObject({ code: 'INVALID_EXTRAS' });
    for (const extra of [{ matchId: 'other' }, { total: 99 }]) {
      const res = await as(s.operator, 'post', `${path}/deliveries`, { ...body, event: { ...body.event, extraType: 'NONE' }, ...extra });
      // An id in the body is ignored in favour of the path; any other extra field is refused.
      expect(res.status, JSON.stringify(extra)).toBe(extra.total ? 422 : 201);
    }
    expect((await s.view()).innings[0]).toMatchObject({ total: 4, legalBalls: 2, version: 2 });
  });

  it('sending a delivery twice scores it once, and an old screen is told to reload', async () => {
    const s = await fixture();
    await s.start();
    const first = await s.ball(four);
    const again = await as(s.operator, 'post', `${first.path}/deliveries`, first.sent);
    expect([again.status, again.body.duplicate, again.body.delivery.id]).toEqual([200, true, first.delivery.id]);
    const old = await as(s.operator, 'post', `${first.path}/deliveries`, { ...first.sent, idempotencyKey: key() });
    expect([old.status, old.body.error.code, old.body.error.details.currentVersion]).toEqual([409, 'STALE_VERSION', 1]);
    expect(await db.delivery.count({ where: { inningsId: first.innings.inningsId } })).toBe(1);
  });

  it('corrections: refused for others and without a reason, kept in the history with who and why', async () => {
    const s = await fixture();
    await s.start();
    const first = await s.ball(four);
    const body = {
      idempotencyKey: key(), expectedVersion: 1, reason: 'It carried for six',
      corrections: [{ action: 'REPLACE', deliveryId: first.delivery.id, event: { ...first.sent.event, batterRuns: 6 } }],
    };
    const stranger = await account('SCORING_OPERATOR');
    expect((await as(stranger, 'post', `${first.path}/corrections`, body)).status).toBe(403);
    expect((await as(admin, 'post', `${first.path}/corrections`, body)).status).toBe(403);
    expect((await as(s.operator, 'post', `${first.path}/corrections`, { ...body, reason: '' })).status).toBe(422);
    expect((await as(s.operator, 'post', `${first.path}/corrections`, body).expect(201)).body.innings.total).toBe(6);
    const { items } = (await as(s.operator, 'get', `${first.path}/history`).expect(200)).body;
    expect(items).toMatchObject([
      { sequence: 2, status: 'CURRENT', correctionType: 'REPLACEMENT', correctsSequence: 1, reason: 'It carried for six', text: 'Bravo 1 to Alpha 1: SIX' },
      { sequence: 1, status: 'CORRECTED', text: 'Bravo 1 to Alpha 1: FOUR' },
    ]);
  });

  it('a whole match over HTTP: the operator confirms each step, the score decides the target and the result', async () => {
    const s = await fixture();
    await s.start();
    expect((await s.endInnings()).body.error.code).toBe('INNINGS_NOT_COMPLETE');
    await s.ball(four);
    await allOut(s);
    expect((await s.view())).toMatchObject({ next: null, innings: [{ complete: true, endReason: 'ALL_OUT' }] });
    expect((await s.endInnings()).status).toBe(200);
    expect(await s.view()).toMatchObject({ status: 'INNINGS_BREAK', startNext: { number: 2, battingTeamId: s.teams[1].id } });
    expect((await s.start(1)).body.innings).toMatchObject({ number: 2, target: 5 });
    await s.ball(four);
    // The operator cannot send a result, or finish before there is one.
    const finish = (body = {}) => s.view().then((v) => as(s.operator, 'post', `${s.base}/complete`, { expectedVersion: v.version, ...body }));
    expect((await finish()).body.error.code).toBe('MATCH_NOT_DECIDED');
    expect((await finish({ winnerTeamId: s.teams[0].id })).body.error.code).toBe('VALIDATION_ERROR');
    const winning = await s.ball({ batterRuns: 1 });
    expect((await s.view()).result.summary).toBe(`${s.teams[1].name} won by 10 wickets`);
    expect((await finish()).body).toMatchObject({ status: 'COMPLETED', result: { type: 'WIN_BY_WICKETS', winnerTeamId: s.teams[1].id } });

    const done = await s.view();
    expect(done).toMatchObject({ status: 'COMPLETED', next: null, startNext: null, resultSummary: `${s.teams[1].name} won by 10 wickets` });
    // The scorecard shown is the one stored.
    for (const innings of done.innings) {
      const where = { inningsId: innings.inningsId };
      expect(await db.scorecard.findUnique({ where })).toMatchObject({ totalRuns: innings.total, wickets: innings.wickets, legalBalls: innings.legalBalls });
      const stored = await db.batterInningsStats.findMany({ where, orderBy: { battingOrder: 'asc' } });
      expect(stored.map((b) => [b.playerId, b.runs, b.balls, b.isOut, b.dismissalText])).toEqual(innings.batters.map((b) => [b.playerId, b.runs, b.balls, b.isOut, b.dismissalText]));
    }
    // A finished match cannot be edited.
    const version = done.innings[1].version;
    const correction = { idempotencyKey: key(), expectedVersion: version, reason: 'Too late', corrections: [{ action: 'REVERSE', deliveryId: winning.delivery.id }] };
    expect((await as(s.operator, 'post', `${winning.path}/corrections`, correction)).body.error.code).toBe('MATCH_NOT_CORRECTABLE');
    expect((await as(s.operator, 'post', `${winning.path}/deliveries`, { ...winning.sent, idempotencyKey: key(), expectedVersion: version })).body.error.code).toBe('INNINGS_NOT_IN_PROGRESS');
    // The Admin sees the same result.
    expect((await as(admin, 'get', `/admin/matches/${s.match.id}`).expect(200)).body).toMatchObject({ status: 'COMPLETED', winnerTeamId: s.teams[1].id });
  });

  it('a match that cannot go on needs a reason and ends as no result', async () => {
    const s = await fixture();
    await s.start();
    await s.ball();
    const { version } = await s.view();
    expect((await as(s.operator, 'post', `${s.base}/end-early`, { expectedVersion: version })).status).toBe(422);
    expect((await as(s.operator, 'post', `${s.base}/end-early`, { expectedVersion: version, reason: 'Rain' }).expect(200)).body).toMatchObject({ status: 'NO_RESULT' });
  });
});
