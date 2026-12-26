import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { BOWLED, WIDE, complete, randomEvent, seeded } from './helpers/scoring.js';
import { createAuditService } from '../src/services/audit.service.js';
import { createScoringService } from '../src/services/scoring.service.js';
import { applyEvent, createInnings } from '../src/scoring/engine.js';
import { FORMAT_RULES } from '../src/scoring/rules.js';

// Phase 6 scoring service against the real PostgreSQL schema. Runs ONLY with TEST_DATABASE_URL set to a disposable
// database. It never reads DATABASE_URL.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) {
  throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
}
const describeDb = testUrl ? (name, fn) => describe(name, fn, 60_000) : describe.skip;

describeDb('Phase 6 scoring service against PostgreSQL', () => {
  let db;
  let audit;
  let scoring;
  let admin;
  const tag = `p6${Date.now()}`;
  let counter = 0;
  const key = () => `key-${tag}-${(counter += 1)}`;
  const four = { batterRuns: 4, isBoundary: true };

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    audit = createAuditService(db);
    scoring = createScoringService({ prisma: db, audit });
    admin = await db.user.create({ data: { email: `admin-${tag}@test.local`, passwordHash: 'x', displayName: 'Admin', role: 'ADMIN' } });
  });
  afterAll(() => closeTestDb());

  const createOperator = async () => {
    counter += 1;
    return db.user.create({
      data: { email: `op${counter}-${tag}@test.local`, passwordHash: 'x', displayName: 'Op', role: 'SCORING_OPERATOR', createdById: admin.id },
    });
  };

  /** A READY match. Team A wins the toss and bats. */
  async function fixture({ decision = 'BAT', format = 'T20I' } = {}) {
    counter += 1;
    const n = `${counter} ${tag}`;
    const operator = await createOperator();
    const teams = [];
    const xi = {};
    for (const [name, countryCode] of [['Alpha', 'AAA'], ['Bravo', 'BBB']]) {
      const team = await db.team.create({ data: { name: `${name} ${n}`, countryCode } });
      const players = Array.from({ length: 11 }, (_, i) => ({ id: `${name[0]}${String(i + 1).padStart(2, '0')}-${counter}-${tag}`, fullName: `${name} ${i + 1}`, role: 'BATTER', teamId: team.id }));
      await db.player.createMany({ data: players });
      teams.push(team);
      xi[team.id] = players.map((p) => p.id);
    }
    const tournament = await db.tournament.create({ data: { name: `Cup ${n}`, format, startDate: new Date(), endDate: new Date(), createdById: admin.id } });
    const venue = await db.venue.create({ data: { name: `Ground ${n}`, city: 'City', country: 'Land' } });
    const match = await db.match.create({
      data: { tournamentId: tournament.id, format, teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id, scheduledStart: new Date(), status: 'READY', createdById: admin.id },
    });
    await db.playingXIEntry.createMany({
      data: teams.flatMap((t) => xi[t.id].map((playerId, i) => ({ matchId: match.id, teamId: t.id, playerId, battingPosition: i + 1 }))),
    });
    await db.toss.create({ data: { matchId: match.id, winnerTeamId: teams[0].id, decision, decidedById: admin.id } });
    await db.matchAssignment.create({ data: { matchId: match.id, operatorId: operator.id, assignedById: admin.id } });
    return scorer({ match, teams, xi, operator, battingFirst: decision === 'BAT' ? 0 : 1 });
  }

  /**
   * Plays through the service the way an operator's screen would: it keeps its own copy of the state to know who bats and
   * bowls next, and sends the version it last saw.
   */
  function scorer(f) {
    const actor = { id: f.operator.id, role: 'SCORING_OPERATOR' };
    const self = {
      ...f, actor, matchVersion: 0, innings: null, state: null,
      openers(battingFirst = f.battingFirst) {
        const batting = self.innings ? 1 - battingFirst : battingFirst;
        const [strikerId, nonStrikerId] = f.xi[f.teams[batting].id];
        return { strikerId, nonStrikerId, bowlerId: f.xi[f.teams[1 - batting].id][0] };
      },
      async start(overrides = {}) {
        const input = { matchId: f.match.id, expectedVersion: self.matchVersion, ...self.openers(), ...overrides };
        const started = await scoring.startInnings({ actor, input });
        self.matchVersion = started.matchVersion;
        self.innings = started.innings;
        const batting = started.innings.battingTeamId;
        const bowling = f.teams.find((t) => t.id !== batting).id;
        self.state = createInnings({ rules: FORMAT_RULES[f.match.format], battingXI: f.xi[batting], bowlingXI: f.xi[bowling], target: started.innings.target });
        return started;
      },
      command: (event, overrides = {}) => ({
        matchId: f.match.id, inningsId: self.innings.inningsId, idempotencyKey: key(), expectedVersion: self.innings.version, event, ...overrides,
      }),
      async ball(event = {}) {
        const input = self.command(complete(self.state, event));
        const saved = await scoring.recordDelivery({ actor, input });
        self.state = applyEvent(self.state, input.event);
        self.innings = saved.innings;
        self.matchVersion = saved.matchVersion;
        return { ...saved, input };
      },
      async balls(...events) {
        const saved = [];
        for (const e of events.flat()) saved.push(await self.ball(e));
        return saved;
      },
      async correct(corrections, overrides = {}) {
        const saved = await scoring.correctDeliveries({
          actor, input: { matchId: f.match.id, inningsId: self.innings.inningsId, idempotencyKey: key(), expectedVersion: self.innings.version, reason: 'Umpire signal misread', corrections, ...overrides },
        });
        self.matchVersion = saved.matchVersion;
        if (saved.innings.inningsId === self.innings.inningsId) self.innings = saved.innings;
        return saved;
      },
      async finishInnings(extra = {}) {
        const done = await scoring.completeInnings({ actor, input: { matchId: f.match.id, inningsId: self.innings.inningsId, expectedVersion: self.innings.version, ...extra } });
        self.matchVersion = done.matchVersion;
        self.innings = done.innings;
        return done;
      },
      finish: () => scoring.completeMatch({ actor, input: { matchId: f.match.id, expectedVersion: self.matchVersion } }),
      endEarly: (reason = 'Rain') => scoring.endMatchEarly({ actor, input: { matchId: f.match.id, expectedVersion: self.matchVersion, reason } }),
      score: () => scoring.getMatch({ actor, matchId: f.match.id }),
    };
    return self;
  }

  const TEN = Array(10).fill(BOWLED);
  const failure = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error('expected the command to be refused'); };
  /** Everything stored for a match, for proving that a refused command changed nothing. */
  async function stored(matchId) {
    const innings = await db.innings.findMany({ where: { matchId }, orderBy: { number: 'asc' } });
    const where = { inningsId: { in: innings.map((i) => i.id) } };
    return JSON.stringify([
      await db.match.findUnique({ where: { id: matchId } }), innings,
      await db.delivery.findMany({ where, orderBy: [{ inningsId: 'asc' }, { sequence: 'asc' }] }),
      await db.scorecard.findMany({ where, orderBy: { inningsId: 'asc' } }),
      await db.batterInningsStats.findMany({ where, orderBy: [{ inningsId: 'asc' }, { battingOrder: 'asc' }] }),
      await db.bowlerInningsStats.findMany({ where, orderBy: [{ inningsId: 'asc' }, { playerId: 'asc' }] }),
      await db.partnership.findMany({ where, orderBy: [{ inningsId: 'asc' }, { ordinal: 'asc' }], omit: { id: true } }),
      await db.fallOfWicket.findMany({ where, orderBy: [{ inningsId: 'asc' }, { wicketNumber: 'asc' }], omit: { id: true } }),
      await db.matchStatusHistory.findMany({ where: { matchId }, orderBy: { createdAt: 'asc' } }),
    ]);
  }
  const unchangedBy = async (matchId, run) => {
    const before = await stored(matchId);
    const result = await run();
    expect(await stored(matchId)).toBe(before);
    return result;
  };
  const deliveries = (s) => db.delivery.findMany({ where: { inningsId: s.innings.inningsId }, orderBy: { sequence: 'asc' } });

  // ---- Starting -------------------------------------------------------------------------------

  it.each([['BAT', 0], ['BOWL', 1]])('the toss decides who bats: winner chose to %s', async (decision, battingTeam) => {
    const s = await fixture({ decision });
    const started = await s.start();
    expect(started.innings).toMatchObject({ number: 1, battingTeamId: s.teams[battingTeam].id, total: 0, version: 0 });
    expect((await db.match.findUnique({ where: { id: s.match.id } })).status).toBe('LIVE');
    expect(await db.matchStatusHistory.findMany({ where: { matchId: s.match.id } })).toMatchObject([{ fromStatus: 'READY', toStatus: 'LIVE', changedById: s.operator.id }]);
    expect(await db.auditLog.findFirst({ where: { action: 'INNINGS_START', targetId: started.innings.inningsId } })).toMatchObject({ actorId: s.operator.id, result: 'SUCCESS' });
  });

  it('refuses to start a match that is not ready, with an old version, or twice', async () => {
    const s = await fixture();
    expect(await failure(s.start({ expectedVersion: 3 }))).toMatchObject({ statusCode: 409, code: 'STALE_VERSION' });
    await db.match.update({ where: { id: s.match.id }, data: { status: 'SCHEDULED' } });
    expect(await failure(s.start())).toMatchObject({ statusCode: 409, code: 'INNINGS_CANNOT_START' });
    await db.match.update({ where: { id: s.match.id }, data: { status: 'READY' } });
    await s.start();
    expect(await failure(s.start())).toMatchObject({ code: 'INNINGS_CANNOT_START' });
    expect(await db.innings.count({ where: { matchId: s.match.id } })).toBe(1);
  });

  // ---- Who may score --------------------------------------------------------------------------

  it('only the assigned, active operator can score; every other attempt is refused, audited and changes nothing', async () => {
    const s = await fixture();
    await s.start();
    const input = s.command(complete(s.state, four));
    const other = await createOperator();
    for (const id of [other.id, admin.id]) {
      const error = await unchangedBy(s.match.id, () => failure(scoring.recordDelivery({ actor: { id, role: 'SCORING_OPERATOR' }, input })));
      expect(error).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
      expect(await db.auditLog.findFirst({ where: { actorId: id, action: 'DELIVERY_RECORD', targetId: s.match.id } })).toMatchObject({ result: 'DENIED' });
    }
    await db.user.update({ where: { id: s.operator.id }, data: { status: 'SUSPENDED' } });
    expect(await failure(scoring.recordDelivery({ actor: s.actor, input }))).toMatchObject({ statusCode: 403 });
    await db.user.update({ where: { id: s.operator.id }, data: { status: 'ACTIVE' } });
    await db.matchAssignment.updateMany({ where: { matchId: s.match.id }, data: { active: false } });
    expect(await failure(scoring.recordDelivery({ actor: s.actor, input }))).toMatchObject({ statusCode: 403 });
    expect(await failure(scoring.recordDelivery({ actor: s.actor, input: { ...input, matchId: 'no-such-match' } }))).toMatchObject({ statusCode: 403 });
    expect(await failure(scoring.getMatch({ actor: { id: other.id }, matchId: s.match.id }))).toMatchObject({ statusCode: 403 });
  });

  // ---- Recording ------------------------------------------------------------------------------

  it('a delivery is stored with its statistics in one step', async () => {
    const s = await fixture();
    await s.start();
    await s.balls(four, WIDE, { batterRuns: 1 }, { ...BOWLED });
    expect(s.innings).toMatchObject({ total: 6, wickets: 1, overs: '0.3', version: 4, lastSequence: 4 });
    const rows = await deliveries(s);
    expect(rows.map((r) => [r.sequence, r.overNumber, r.ballInOver, r.isLegal])).toEqual([[1, 0, 1, true], [2, 0, 2, false], [3, 0, 2, true], [4, 0, 3, true]]);
    expect(rows.every((r) => r.scoredById === s.operator.id)).toBe(true);
    const where = { inningsId: s.innings.inningsId };
    expect(await db.scorecard.findUnique({ where })).toMatchObject({ totalRuns: 6, wickets: 1, legalBalls: 3, extras: 1, wides: 1 });
    const [one, two] = s.xi[s.teams[0].id];
    expect(await db.batterInningsStats.findMany({ where, orderBy: { battingOrder: 'asc' } })).toMatchObject([
      { playerId: one, runs: 5, balls: 2, fours: 1, isOut: false }, { playerId: two, runs: 0, balls: 1, isOut: true, dismissalText: 'b Bravo 1' },
    ]);
    expect(await db.bowlerInningsStats.findMany({ where })).toMatchObject([{ legalBalls: 3, runsConceded: 6, wickets: 1, wides: 1 }]);
    expect(await db.fallOfWicket.findMany({ where })).toMatchObject([{ wicketNumber: 1, runs: 6, overText: '0.3', deliveryId: rows[3].id }]);
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
    expect((await s.score()).innings[0]).toMatchObject({ total: 6, wickets: 1, version: 4 });
  });

  it('the statistics check notices a stored total that does not match the history', async () => {
    const s = await fixture();
    await s.start();
    await s.ball(four);
    await db.scorecard.update({ where: { inningsId: s.innings.inningsId }, data: { totalRuns: 99 } });
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([{ inningsId: s.innings.inningsId, table: 'scorecard' }]);
    expect((await s.score()).innings[0].total).toBe(4);
  });

  it('refused deliveries change nothing: broken rules, unknown fields, missing keys, wrong innings', async () => {
    const s = await fixture();
    await s.start();
    await s.ball({ batterRuns: 1 });
    const good = complete(s.state, {});
    await unchangedBy(s.match.id, async () => {
      const send = (input) => failure(scoring.recordDelivery({ actor: s.actor, input }));
      expect(await send(s.command({ ...good, batterId: good.nonStrikerId, nonStrikerId: good.batterId }))).toMatchObject({ statusCode: 422, code: 'WRONG_BATTER' });
      expect(await send(s.command({ ...good, extraType: 'WIDE' }))).toMatchObject({ statusCode: 422, code: 'INVALID_EXTRAS' });
      expect((await send(s.command({ ...good, total: 400 }))).name).toBe('ZodError');
      expect((await send(s.command(good, { score: 400 }))).name).toBe('ZodError');
      for (const field of ['matchId', 'inningsId', 'idempotencyKey', 'expectedVersion', 'event']) {
        expect((await send(s.command(good, { [field]: undefined }))).name, field).toBe('ZodError');
      }
      expect(await send(s.command(good, { inningsId: 'someone-elses' }))).toMatchObject({ statusCode: 404, code: 'INNINGS_NOT_FOUND' });
      expect(await send(s.command(good, { expectedVersion: 0 }))).toMatchObject({ statusCode: 409, code: 'STALE_VERSION', details: { currentVersion: 1, lastSequence: 1 } });
    });
  });

  // ---- Duplicates and concurrency ---------------------------------------------------------------

  it('sending the same command again returns the first result and scores once', async () => {
    const s = await fixture();
    await s.start();
    const first = await s.ball(four);
    await s.ball({ batterRuns: 1 });
    const again = await unchangedBy(s.match.id, () => scoring.recordDelivery({ actor: s.actor, input: first.input }));
    expect(again).toMatchObject({ duplicate: true, delivery: { id: first.delivery.id }, innings: { total: 4, legalBalls: 1 } });
    const changed = { ...first.input, event: { ...first.input.event, batterRuns: 6 } };
    expect(await failure(scoring.recordDelivery({ actor: s.actor, input: changed }))).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('ten copies of one command at the same moment score one delivery', async () => {
    const s = await fixture();
    await s.start();
    const input = s.command(complete(s.state, four));
    const results = await Promise.all(Array.from({ length: 10 }, () => scoring.recordDelivery({ actor: s.actor, input })));
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(new Set(results.map((r) => r.delivery.id)).size).toBe(1);
    expect(await deliveries(s)).toHaveLength(1);
    expect(await db.scorecard.findUnique({ where: { inningsId: s.innings.inningsId } })).toMatchObject({ totalRuns: 4, legalBalls: 1 });
  });

  it('ten different deliveries for the same version: one is scored, nine are told to reload', async () => {
    const s = await fixture();
    await s.start();
    const outcomes = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => scoring.recordDelivery({
      actor: s.actor, input: s.command(complete(s.state, { batterRuns: i % 4 })),
    })));
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === 'rejected').map((o) => o.reason.code)).toEqual(Array(9).fill('STALE_VERSION'));
    expect(await deliveries(s)).toHaveLength(1);
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
  });

  it('a delivery and a correction at the same moment: exactly one is accepted', async () => {
    const s = await fixture();
    await s.start();
    const first = await s.ball(four);
    const base = { matchId: s.match.id, inningsId: s.innings.inningsId, expectedVersion: s.innings.version };
    const outcomes = await Promise.allSettled([
      scoring.recordDelivery({ actor: s.actor, input: { ...base, idempotencyKey: key(), event: complete(s.state, {}) } }),
      scoring.correctDeliveries({ actor: s.actor, input: { ...base, idempotencyKey: key(), reason: 'It was a six', corrections: [{ action: 'REPLACE', deliveryId: first.delivery.id, event: { ...first.input.event, batterRuns: 6 } }] } }),
    ]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(outcomes.find((o) => o.status === 'rejected').reason.code).toBe('STALE_VERSION');
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
  });

  it('one key used for two matches at the same moment scores in one of them only', async () => {
    const [a, b] = [await fixture(), await fixture()];
    await a.start();
    await b.start();
    const idempotencyKey = key();
    const outcomes = await Promise.allSettled([a, b].map((s) => scoring.recordDelivery({ actor: s.actor, input: s.command(complete(s.state, four), { idempotencyKey }) })));
    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(outcomes.find((o) => o.status === 'rejected').reason).toMatchObject({ statusCode: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect((await deliveries(a)).length + (await deliveries(b)).length).toBe(1);
  });

  it('while another transaction holds the match, scoring gives up after the bounded wait and writes nothing', async () => {
    const s = await fixture();
    await s.start();
    const input = s.command(complete(s.state, four));
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let locked;
    const ready = new Promise((resolve) => { locked = resolve; });
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Match" WHERE id = ${s.match.id} FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 15_000 });
    await ready;
    const started = Date.now();
    const error = await failure(scoring.recordDelivery({ actor: s.actor, input }));
    const waited = Date.now() - started;
    release();
    await holder;
    expect(error).toMatchObject({ statusCode: 409, code: 'MATCH_BUSY' });
    expect(waited).toBeGreaterThanOrEqual(1800);
    expect(waited).toBeLessThan(4500);
    expect(await deliveries(s)).toHaveLength(0);
    // The same command is safe to send again.
    expect(await scoring.recordDelivery({ actor: s.actor, input })).toMatchObject({ duplicate: false, innings: { total: 4 } });
  });

  // ---- Corrections --------------------------------------------------------------------------------

  it('a correction adds a row, keeps the original, records who and why, and recalculates everything', async () => {
    const s = await fixture();
    await s.start();
    const [first] = await s.balls(four, {}, { batterRuns: 1 });
    const saved = await s.correct([{ action: 'REPLACE', deliveryId: first.delivery.id, event: { ...first.input.event, batterRuns: 6 } }]);
    expect(saved.innings).toMatchObject({ total: 7, version: 4, lastSequence: 4 });
    const rows = await deliveries(s);
    expect(rows[0]).toEqual(first.delivery);
    expect(rows[3]).toMatchObject({ sequence: 4, overNumber: 0, ballInOver: 1, batterRuns: 6, correctsDeliveryId: rows[0].id, correctionType: 'REPLACEMENT', scoredById: s.operator.id });
    expect(await db.scoringCorrection.findUnique({ where: { originalDeliveryId: rows[0].id } })).toMatchObject({ reason: 'Umpire signal misread', actorId: s.operator.id });
    expect(await db.batterInningsStats.findFirst({ where: { inningsId: s.innings.inningsId, battingOrder: 1 } })).toMatchObject({ runs: 7, fours: 0, sixes: 1 });
    const record = await db.auditLog.findFirst({ where: { action: 'SCORING_CORRECTION', targetId: s.innings.inningsId } });
    expect(record).toMatchObject({ actorId: s.operator.id, result: 'SUCCESS', before: { score: ['5/0 (0.3)'] }, after: { score: ['7/0 (0.3)'], reason: 'Umpire signal misread' } });
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);

    // Play goes on after a correction, and only the newest version can be corrected again.
    await s.ball({});
    expect(await failure(s.correct([{ action: 'REVERSE', deliveryId: rows[0].id }]))).toMatchObject({ code: 'ALREADY_CORRECTED', details: { deliveryId: rows[3].id } });
    expect((await s.correct([{ action: 'REPLACE', deliveryId: rows[3].id, event: first.input.event }])).innings.total).toBe(5);
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
  });

  it('reversing the last wicket brings the batter back and removes the wicket records', async () => {
    const s = await fixture();
    await s.start();
    const [, wicket] = await s.balls({ batterRuns: 1 }, BOWLED);
    const saved = await s.correct([{ action: 'REVERSE', deliveryId: wicket.delivery.id }]);
    expect(saved.innings).toMatchObject({ total: 1, wickets: 0, legalBalls: 1, needsBatter: false, strikerId: wicket.input.event.batterId });
    expect(await db.fallOfWicket.count({ where: { inningsId: s.innings.inningsId } })).toBe(0);
    expect(await deliveries(s)).toHaveLength(3);
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
  });

  it('a correction that breaks later balls is refused and names the ball; correcting both together works', async () => {
    const s = await fixture();
    await s.start();
    const [one, two] = await s.balls({ batterRuns: 1 }, {});
    const twoRuns = { ...one.input.event, batterRuns: 2 };
    const error = await unchangedBy(s.match.id, () => failure(s.correct([{ action: 'REPLACE', deliveryId: one.delivery.id, event: twoRuns }])));
    expect(error).toMatchObject({ statusCode: 409, code: 'CORRECTION_CONFLICT', details: { rule: 'WRONG_BATTER', conflictsWith: { deliveryId: two.delivery.id, sequence: 2 } } });
    const swapped = { ...two.input.event, batterId: two.input.event.nonStrikerId, nonStrikerId: two.input.event.batterId };
    const both = [{ action: 'REPLACE', deliveryId: one.delivery.id, event: twoRuns }, { action: 'REPLACE', deliveryId: two.delivery.id, event: swapped }];
    expect(await s.correct(both)).toMatchObject({ innings: { total: 2, version: 3, lastSequence: 4 }, corrections: [{ sequence: 3 }, { sequence: 4 }] });
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
  });

  it('refuses corrections without a reason, that change nothing, name an unknown event, or name one twice', async () => {
    const s = await fixture();
    await s.start();
    const first = await s.ball(four);
    const reverse = { action: 'REVERSE', deliveryId: first.delivery.id };
    await unchangedBy(s.match.id, async () => {
      expect((await failure(s.correct([reverse], { reason: ' ' }))).name).toBe('ZodError');
      expect(await failure(s.correct([{ action: 'REPLACE', deliveryId: first.delivery.id, event: first.input.event }]))).toMatchObject({ statusCode: 422, code: 'NOTHING_TO_CORRECT' });
      expect(await failure(s.correct([{ ...reverse, deliveryId: 'unknown' }]))).toMatchObject({ statusCode: 404, code: 'DELIVERY_NOT_FOUND' });
      expect(await failure(s.correct([reverse, reverse]))).toMatchObject({ statusCode: 409, code: 'ALREADY_CORRECTED' });
    });
  });

  it('sending the same correction again returns the first result', async () => {
    const s = await fixture();
    await s.start();
    const [a, b] = await s.balls(four, four);
    const input = {
      matchId: s.match.id, inningsId: s.innings.inningsId, idempotencyKey: key(), expectedVersion: s.innings.version, reason: 'Both were sixes',
      corrections: [a, b].map((x) => ({ action: 'REPLACE', deliveryId: x.delivery.id, event: { ...x.input.event, batterRuns: 6 } })),
    };
    const first = await scoring.correctDeliveries({ actor: s.actor, input });
    const again = await unchangedBy(s.match.id, () => scoring.correctDeliveries({ actor: s.actor, input }));
    expect(again).toMatchObject({ duplicate: true, corrections: first.corrections, innings: { total: 12 } });
    expect(await failure(scoring.correctDeliveries({ actor: s.actor, input: { ...input, corrections: input.corrections.slice(0, 1) } }))).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
  });

  it('the correction and its audit record are saved together or not at all', async () => {
    const s = await fixture();
    await s.start();
    const first = await s.ball(four);
    // Fails after the audit row is written, so a row saved outside the transaction would be left behind.
    const broken = createScoringService({
      prisma: db, audit: { record: async (...args) => { await audit.record(...args); throw new Error('injected failure after audit'); } },
    });
    const input = { matchId: s.match.id, inningsId: s.innings.inningsId, idempotencyKey: key(), expectedVersion: 1, reason: 'It was a six', corrections: [{ action: 'REVERSE', deliveryId: first.delivery.id }] };
    await unchangedBy(s.match.id, async () => {
      expect((await failure(broken.correctDeliveries({ actor: s.actor, input }))).message).toBe('injected failure after audit');
    });
    expect(await db.auditLog.count({ where: { action: 'SCORING_CORRECTION', targetId: s.innings.inningsId } })).toBe(0);
    expect(await db.scoringCorrection.count({ where: { originalDeliveryId: first.delivery.id } })).toBe(0);
  });

  it('correcting the first innings during the second moves the target and makes the other screen reload', async () => {
    const s = await fixture();
    await s.start();
    const [first] = await s.balls(four, TEN);
    const firstInnings = (await s.finishInnings()).innings;
    await s.start();
    await s.ball({ batterRuns: 1 });
    const saved = await s.correct([{ action: 'REPLACE', deliveryId: first.delivery.id, event: { ...first.input.event, batterRuns: 6 } }], { inningsId: firstInnings.inningsId, expectedVersion: firstInnings.version });
    expect(saved.innings).toMatchObject({ number: 1, total: 6, status: 'COMPLETED' });
    const second = await db.innings.findUnique({ where: { id: s.innings.inningsId } });
    expect(second).toMatchObject({ target: 7, version: 2 });
    expect(await failure(s.ball({}))).toMatchObject({ code: 'STALE_VERSION' });
    // The first innings cannot be left unfinished once the second has begun.
    const lastWicket = (await db.delivery.findFirst({ where: { inningsId: firstInnings.inningsId, sequence: 11 } })).id;
    expect(await failure(s.correct([{ action: 'REVERSE', deliveryId: lastWicket }], { inningsId: firstInnings.inningsId, expectedVersion: saved.innings.version })))
      .toMatchObject({ code: 'CORRECTION_CONFLICT', details: { rule: 'PREVIOUS_INNINGS_INCOMPLETE' } });
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
  });

  it('reversing the tenth wicket during the break reopens the innings', async () => {
    const s = await fixture();
    await s.start();
    const saved = await s.balls(TEN);
    await s.finishInnings();
    expect((await s.correct([{ action: 'REVERSE', deliveryId: saved.at(-1).delivery.id }])).innings).toMatchObject({ status: 'IN_PROGRESS', wickets: 9 });
    expect(await db.match.findUnique({ where: { id: s.match.id } })).toMatchObject({ status: 'LIVE' });
    expect(await db.innings.findUnique({ where: { id: s.innings.inningsId } })).toMatchObject({ completedAt: null, endReason: null });
  });

  // ---- Finishing ------------------------------------------------------------------------------------

  it('a full match: innings, break, chase and a result decided by the score, after which nothing can change', async () => {
    const s = await fixture();
    await s.start();
    expect(await failure(s.finishInnings())).toMatchObject({ statusCode: 409, code: 'INNINGS_NOT_COMPLETE' });
    await s.balls(four, TEN);
    expect(await failure(s.finish())).toMatchObject({ code: 'MATCH_NOT_DECIDED' });
    expect(await failure(s.ball({ batterId: s.state.battingXI[0], nonStrikerId: s.state.battingXI[1] }))).toMatchObject({ code: 'INNINGS_COMPLETE' });
    await s.finishInnings();
    expect(await db.match.findUnique({ where: { id: s.match.id } })).toMatchObject({ status: 'INNINGS_BREAK' });
    expect((await s.start()).innings).toMatchObject({ number: 2, target: 5, runsNeeded: 5, battingTeamId: s.teams[1].id });
    const last = (await s.balls(BOWLED, { batterRuns: 1 }, four)).at(-1);
    expect(last.result).toMatchObject({ type: 'WIN_BY_WICKETS', margin: 9 });
    expect(await failure(s.endEarly())).toMatchObject({ code: 'MATCH_ALREADY_DECIDED' });
    expect(await s.finish()).toMatchObject({ status: 'COMPLETED', result: { summary: `${s.teams[1].name} won by 9 wickets` } });
    expect(await db.match.findUnique({ where: { id: s.match.id } })).toMatchObject({ status: 'COMPLETED', resultType: 'WIN_BY_WICKETS', winnerTeamId: s.teams[1].id });
    expect((await db.matchStatusHistory.findMany({ where: { matchId: s.match.id }, orderBy: { createdAt: 'asc' } })).map((h) => h.toStatus)).toEqual(['LIVE', 'INNINGS_BREAK', 'LIVE', 'COMPLETED']);
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
    const { version } = await db.innings.findUnique({ where: { id: s.innings.inningsId } });
    await unchangedBy(s.match.id, async () => {
      expect(await failure(s.correct([{ action: 'REVERSE', deliveryId: last.delivery.id }], { expectedVersion: version }))).toMatchObject({ code: 'MATCH_NOT_CORRECTABLE' });
      expect(await failure(scoring.recordDelivery({ actor: s.actor, input: s.command(last.input.event, { expectedVersion: version }) }))).toMatchObject({ code: 'INNINGS_NOT_IN_PROGRESS' });
      // A late retry of the winning ball still gets its original answer.
      expect(await scoring.recordDelivery({ actor: s.actor, input: last.input })).toMatchObject({ duplicate: true, result: { type: 'WIN_BY_WICKETS' } });
    });
  });

  it('equal scores are a tie with no winner', async () => {
    const s = await fixture();
    await s.start();
    await s.balls(four, TEN);
    await s.finishInnings();
    await s.start();
    await s.balls(four, TEN);
    expect(await s.finish()).toMatchObject({ status: 'COMPLETED', result: { type: 'TIE', summary: 'Match tied' } });
    expect(await db.match.findUnique({ where: { id: s.match.id } })).toMatchObject({ resultType: 'TIE', winnerTeamId: null });
  });

  it('ending early: abandoned before a ball, no result after one', async () => {
    const untouched = await fixture();
    expect(await untouched.endEarly()).toMatchObject({ status: 'ABANDONED', result: { type: 'ABANDONED' } });
    const started = await fixture();
    await started.start();
    const only = await started.ball({});
    expect(await started.endEarly()).toMatchObject({ status: 'NO_RESULT', result: { type: 'NO_RESULT' } });
    expect(await db.innings.findUnique({ where: { id: only.delivery.inningsId } })).toMatchObject({ status: 'COMPLETED', endReason: 'MATCH_ENDED' });
    expect((await started.score()).innings[0]).toMatchObject({ total: 0, legalBalls: 1 });
    // A ball that was recorded by mistake and reversed was never bowled.
    const mistaken = await fixture();
    await mistaken.start();
    const ball = await mistaken.ball({});
    await mistaken.correct([{ action: 'REVERSE', deliveryId: ball.delivery.id }]);
    expect(await mistaken.endEarly()).toMatchObject({ status: 'ABANDONED' });
  });

  it('an innings with nobody left to come in can be closed, and the score is rebuilt the same way', async () => {
    const s = await fixture();
    await s.start();
    await s.balls(four, BOWLED);
    expect(await s.finishInnings({ noBatterAvailable: true })).toMatchObject({ innings: { complete: true, endReason: 'NO_BATTER_AVAILABLE', total: 4 } });
    expect((await s.start()).innings.target).toBe(5);
  });

  it('a random match with corrections: stored statistics always equal the rebuilt history', async () => {
    const s = await fixture();
    const random = seeded(20261226);
    await s.start();
    for (let i = 0; i < 90 && s.state.status === 'IN_PROGRESS'; i += 1) {
      const last = await s.ball(randomEvent(s.state, random, { wicketRate: 0.07 }));
      // Swap a no-run ball for a boundary now and then: it moves nobody, so later balls still fit.
      if (last.input.event.kind !== 'NON_BALL' && !last.input.event.dismissalType && !last.input.event.extraType && !last.input.event.batterRuns && random() < 0.3) {
        await s.correct([{ action: 'REPLACE', deliveryId: last.delivery.id, event: { ...last.input.event, ...four } }]);
        s.state.total += 4;
      }
      expect(s.innings.total).toBe(s.state.total);
    }
    expect(s.innings.legalBalls).toBeGreaterThan(30);
    expect(await db.scoringCorrection.count({ where: { actorId: s.operator.id } })).toBeGreaterThan(0);
    expect(await scoring.findStatisticsMismatches(s.match.id)).toEqual([]);
  });

  // ---- Database rules --------------------------------------------------------------------------------

  it('the database itself refuses inconsistent rows and any change to the history', async () => {
    const s = await fixture();
    await s.start();
    const first = await s.ball(four);
    await s.correct([{ action: 'REVERSE', deliveryId: first.delivery.id }]);
    const row = (data) => db.delivery.create({ data: { ...first.delivery, id: undefined, idempotencyKey: key(), sequence: 50, ...data } });
    await expect(row({ kind: 'NON_BALL', isLegal: true })).rejects.toThrow(/delivery_non_ball/);
    await expect(row({ batterRuns: 0, extraType: 'PENALTY', extraRuns: 5 })).rejects.toThrow(/delivery_penalty_non_ball/);
    await expect(row({ batterRuns: 0, isLegal: false, extraType: 'NO_BALL', extraRuns: 2 })).rejects.toThrow(/delivery_no_ball_runs_type/);
    await expect(row({ correctsDeliveryId: first.delivery.id })).rejects.toThrow(/delivery_correction_type/);
    await expect(row({ correctsDeliveryId: first.delivery.id, correctionType: 'REVERSAL' })).rejects.toThrow(/correctsDeliveryId/);
    await expect(row({ sequence: 1 })).rejects.toThrow(/Unique constraint/);
    await expect(db.scoringCorrection.updateMany({ where: { originalDeliveryId: first.delivery.id }, data: { reason: 'changed' } })).rejects.toThrow(/append-only/);
    await expect(db.scoringCorrection.deleteMany({ where: { originalDeliveryId: first.delivery.id } })).rejects.toThrow(/append-only/);
    await expect(db.delivery.update({ where: { id: first.delivery.id }, data: { batterRuns: 6 } })).rejects.toThrow(/append-only/);
  });
});
