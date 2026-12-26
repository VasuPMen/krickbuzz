import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { sanitizeError } from './helpers/sanitizeError.js';
import pino from 'pino';
import { createAdminOpsService } from '../src/services/adminOps.service.js';
import { createAuditService } from '../src/services/audit.service.js';
import { createPasswordService } from '../src/security/password.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { instrumentClient } from './helpers/connectionDiagnostics.js';

// PostgreSQL concurrency tests for the Phase 5 transaction and locking design.
// Run ONLY with TEST_DATABASE_URL set to a disposable branch. Two independent Prisma clients stand in for two
// concurrent requests, so the locks are exercised by real PostgreSQL row locks.
const testUrl = process.env.TEST_DATABASE_URL;
// When the runner requires the database, a missing URL is a failure, never a silent skip.
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) {
  throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
}
const describeDb = testUrl ? (name, fn) => describe(name, fn, 180_000) : describe.skip;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PASSWORD_HASH = 'not-a-login-hash';
const ADMIN_PASSWORD = 'correct-horse-battery';
const silent = pino({ level: 'silent' });
const withLimit = (url, n) => {
  const u = new URL(url);
  u.searchParams.set('connection_limit', String(n));
  return u.toString();
};

// The most recent outcomes in the current test, printed only if that test fails.
let recentOutcomes = [];
// Diagnostics only: logs the start, elapsed time and a sanitized error for one verification read. The read's
// result or error is returned unchanged. It adds no retry and no timeout.
async function timedRead(label, client, read) {
  const started = Date.now();
  console.log(`[READ] ${label} start client=${client}`);
  try {
    const value = await read();
    console.log(`[READ] ${label} ok elapsed=${Date.now() - started}ms`);
    return value;
  } catch (error) {
    const described = sanitizeError(error, 1);
    console.log(`[READ] ${label} FAILED elapsed=${Date.now() - started}ms name=${described.name} code=${described.code} sqlstate=${described.sqlstate} stage=verification-read`);
    throw error;
  }
}
// Waits for a promise and reports its outcome instead of throwing, so timings can be compared.
// `code` and `statusCode` are read from the error object itself (AppError sets code and statusCode).
const outcome = (promise) => promise.then(
  (value) => ({ ok: true, value }),
  (error) => {
    const sanitized = sanitizeError(error);
    recentOutcomes.push(sanitized);
    return { ok: false, error, code: error?.code, statusCode: error?.statusCode, sanitized };
  },
);

describeDb('Phase 5 concurrency and locking against PostgreSQL', () => {
  let dbMain;
  let dbA;
  let dbB;
  let svcMain;
  let svcA;
  let svcB;
  const passwords = createPasswordService({ rounds: 10 });
  const tagBase = `c${Date.now()}`;
  let counter = 0;

  async function makeFixture(label) {
    counter += 1;
    const tag = `${tagBase}-${label}-${counter}`;
    const admin = await dbMain.user.create({
      data: { email: `adm-${tag}@test.local`, passwordHash: await passwords.hash(ADMIN_PASSWORD), displayName: 'Admin', role: 'ADMIN', status: 'ACTIVE' },
    });
    const actor = { id: admin.id, role: 'ADMIN' };
    const teams = [];
    for (const code of ['AAA', 'BBB']) {
      teams.push(await dbMain.team.create({ data: { name: `Team ${code} ${tag}`, countryCode: code } }));
    }
    const venue = await dbMain.venue.create({ data: { name: `Ground ${tag}`, city: 'City', country: 'Land' } });
    const tournament = await dbMain.tournament.create({
      data: {
        name: `Cup ${tag}`, format: 'T20I', status: 'UPCOMING', createdById: admin.id,
        startDate: new Date(Date.now() + 86_400_000), endDate: new Date(Date.now() + 10 * 86_400_000),
      },
    });
    const players = {};
    for (const team of teams) {
      await dbMain.tournamentTeam.create({ data: { tournamentId: tournament.id, teamId: team.id } });
      const squad = await dbMain.squad.create({ data: { tournamentId: tournament.id, teamId: team.id } });
      players[team.id] = [];
      for (let i = 0; i < 11; i += 1) {
        const player = await dbMain.player.create({ data: { fullName: `P${i} ${team.countryCode} ${tag}`, role: 'BATTER', teamId: team.id } });
        await dbMain.squadPlayer.create({ data: { squadId: squad.id, playerId: player.id } });
        players[team.id].push(player.id);
      }
    }
    const match = await dbMain.match.create({
      data: {
        tournamentId: tournament.id, format: 'T20I', teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id,
        scheduledStart: new Date(Date.now() + 2 * 86_400_000), status: 'SCHEDULED', version: 0, createdById: admin.id,
      },
    });
    const operator = await dbMain.user.create({
      data: { email: `op-${tag}@test.local`, passwordHash: PASSWORD_HASH, displayName: 'Operator', role: 'SCORING_OPERATOR', status: 'ACTIVE', createdById: admin.id },
    });
    return { tag, admin, actor, teams, players, venue, tournament, match, operator };
  }

  // Playing XI for both teams and the toss, written directly as fixture data. No assignment.
  async function prepareWithoutAssignment(f) {
    for (const team of f.teams) {
      for (const playerId of f.players[team.id]) {
        await dbMain.playingXIEntry.create({ data: { matchId: f.match.id, teamId: team.id, playerId } });
      }
    }
    await dbMain.toss.create({ data: { matchId: f.match.id, winnerTeamId: f.teams[0].id, decision: 'BAT', decidedById: f.admin.id } });
  }

  async function prepare(f) {
    await prepareWithoutAssignment(f);
    await dbMain.matchAssignment.create({ data: { matchId: f.match.id, operatorId: f.operator.id, assignedById: f.admin.id, active: true } });
  }

  // Holds the match row lock in one transaction for `holdMs`, using the same statement the service uses.
  // The holder's own timeout is raised to the test's hold time, so the holder is not the thing that ends.
  function holdMatchLock(matchId, holdMs, extra = async () => {}) {
    return dbA.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Match" WHERE id = ${matchId} FOR UPDATE`;
      await extra(tx);
      await tx.$executeRawUnsafe(`SELECT pg_sleep(${holdMs / 1000})`);
    }, { timeout: holdMs + 30_000 });
  }

  afterEach((context) => {
    if (context.task.result?.state === 'fail') {
      console.log(`[FAILURE-DETAIL] ${context.task.name}: ${JSON.stringify(recentOutcomes)}`);
    }
    recentOutcomes = [];
  });

  beforeAll(async () => {
    dbMain = instrumentClient(getTestDb(testUrl), 'concurrency-dbMain');
    dbA = instrumentClient(new PrismaClient({ datasources: { db: { url: withLimit(testUrl, 5) } } }), 'concurrency-dbA');
    dbB = instrumentClient(new PrismaClient({ datasources: { db: { url: withLimit(testUrl, 5) } } }), 'concurrency-dbB');
    await dbMain.$connect();
    await dbA.$connect();
    await dbB.$connect();
    svcMain = createAdminOpsService({ prisma: dbMain, audit: createAuditService(dbMain), passwords });
    svcA = createAdminOpsService({ prisma: dbA, audit: createAuditService(dbA), passwords });
    svcB = createAdminOpsService({ prisma: dbB, audit: createAuditService(dbB), passwords });

    // Fault switches for this file only, so it does not depend on the other suite's objects.
    await dbMain.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "KbP5cFault" (name TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL DEFAULT FALSE)`);
    await dbMain.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION kb_p5c_audit_fault() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF EXISTS (SELECT 1 FROM "KbP5cFault" WHERE name = NEW.action AND enabled) THEN
          RAISE EXCEPTION 'injected audit fault: %', NEW.action;
        END IF;
        RETURN NEW;
      END $f$`);
    await dbMain.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION kb_p5c_slow_assignment() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF EXISTS (SELECT 1 FROM "KbP5cFault" WHERE name = 'MatchAssignment.slow' AND enabled) THEN
          PERFORM pg_sleep(1.5);
        END IF;
        RETURN NEW;
      END $f$`);
    await dbMain.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p5c_audit_fault ON "AuditLog"`);
    await dbMain.$executeRawUnsafe(`CREATE TRIGGER kb_p5c_audit_fault BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION kb_p5c_audit_fault()`);
    await dbMain.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p5c_slow_assignment ON "MatchAssignment"`);
    await dbMain.$executeRawUnsafe(`CREATE TRIGGER kb_p5c_slow_assignment BEFORE INSERT ON "MatchAssignment" FOR EACH ROW EXECUTE FUNCTION kb_p5c_slow_assignment()`);
  });

  afterAll(async () => {
    await dbMain.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p5c_audit_fault ON "AuditLog"`);
    await dbMain.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p5c_slow_assignment ON "MatchAssignment"`);
    await dbMain.$executeRawUnsafe(`DROP FUNCTION IF EXISTS kb_p5c_audit_fault()`);
    await dbMain.$executeRawUnsafe(`DROP FUNCTION IF EXISTS kb_p5c_slow_assignment()`);
    await dbMain.$executeRawUnsafe(`DROP INDEX IF EXISTS kb_p5c_probe_req`);
    await dbMain.$executeRawUnsafe(`DROP TABLE IF EXISTS "KbP5cFault"`);
    await dbA.$disconnect();
    await dbB.$disconnect();
    await closeTestDb();
  });

  const setFault = (name, enabled) => dbMain.$executeRawUnsafe(
    `INSERT INTO "KbP5cFault" (name, enabled) VALUES ('${name}', ${enabled}) ON CONFLICT (name) DO UPDATE SET enabled = ${enabled}`,
  );
  const auditRows = (action, matchId) => dbMain.auditLog.findMany({ where: { action, targetId: matchId } });

  describe('A. match row locking', () => {
    it('a conflicting change waits for the match lock, then reads the committed state', async () => {
      const f = await makeFixture('a1');
      const holder = holdMatchLock(f.match.id, 2000, (tx) => tx.match.update({ where: { id: f.match.id }, data: { status: 'LIVE' } }));
      await sleep(300);
      const started = Date.now();
      const attempt = outcome(svcB.setToss({ actor: f.actor, matchId: f.match.id, input: { winnerTeamId: f.teams[1].id, decision: 'BOWL' }, requestId: 'a1' }));
      await holder;
      const result = await attempt;
      const waited = Date.now() - started;
      console.log(`[A1] waited ${waited} ms; result ${result.ok ? 'ok' : result.code}`);
      expect(waited).toBeGreaterThanOrEqual(1500);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('MATCH_NOT_EDITABLE');
      expect(await dbMain.toss.findUnique({ where: { matchId: f.match.id } })).toBeNull();
    });

    it('mark-ready does not accept a toss deleted by a transaction that committed before the lock was granted', async () => {
      const f = await makeFixture('a2');
      await prepare(f);
      const holder = holdMatchLock(f.match.id, 2000, (tx) => tx.toss.delete({ where: { matchId: f.match.id } }));
      await sleep(300);
      const attempt = outcome(svcB.markReady({ actor: f.actor, matchId: f.match.id, requestId: 'a2' }));
      await holder;
      const result = await attempt;
      console.log(`[A2] mark-ready result ${result.ok ? 'ok' : result.code}`);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('MATCH_NOT_READY');
      expect((await dbMain.match.findUnique({ where: { id: f.match.id } })).status).toBe('SCHEDULED');
      expect(await dbMain.matchStatusHistory.count({ where: { matchId: f.match.id, toStatus: 'READY' } })).toBe(0);
      expect(await auditRows('MATCH_MARK_READY', f.match.id)).toHaveLength(0);
    });
  });

  describe('B. operator locking', () => {
    it('a deactivation waits for an in-flight share lock on the operator, and readiness then refuses the match', async () => {
      const f = await makeFixture('b1');
      await prepare(f);
      // Both operations are wrapped so that each always settles to a value. Promise.all waits for both before any
      // assertion or cleanup runs, so a holder failure cannot leave the deactivation running into cleanup. The holder
      // failure is asserted below rather than swallowed.
      const holder = dbA.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${f.operator.id} FOR SHARE`;
        await tx.$executeRawUnsafe('SELECT pg_sleep(2)');
      }, { timeout: 32_000 }).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
      await sleep(300);
      const started = Date.now();
      const deactivate = outcome(svcB.updateOperator({ actor: f.actor, id: f.operator.id, input: { status: 'SUSPENDED' }, requestId: 'b1' }))
        .then((settled) => ({ ...settled, settledAt: Date.now() }));
      const [holderResult, result] = await Promise.all([holder, deactivate]);
      if (holderResult.ok) {
        console.log('[B1] holder ok');
      } else {
        const described = sanitizeError(holderResult.error, 1);
        console.log(`[B1] holder FAILED name=${described.name} code=${described.code} sqlstate=${described.sqlstate}`);
      }
      expect(holderResult.ok, 'the holder transaction must complete').toBe(true);
      const waited = result.settledAt - started;
      console.log(`[B1] deactivation waited ${waited} ms; result ${result.ok ? 'ok' : result.code}`);
      expect(waited).toBeGreaterThanOrEqual(1500);
      expect(result.ok).toBe(true);
      const readiness = await svcMain.readiness({ actor: f.actor, matchId: f.match.id });
      expect(readiness.ready).toBe(false);
      expect(readiness.checks.operatorEligible).toBe(false);
    });

    it('assignment and deactivation racing never leave a suspended operator on a match marked READY', async () => {
      const runs = [];
      for (let i = 0; i < 4; i += 1) {
        const f = await makeFixture(`b2-${i}`);
        await prepareWithoutAssignment(f);
        const [assign, deactivate] = await Promise.all([
          outcome(svcA.assignOperator({ actor: f.actor, matchId: f.match.id, operatorId: f.operator.id, requestId: `b2a${i}` })),
          outcome(svcB.updateOperator({ actor: f.actor, id: f.operator.id, input: { status: 'SUSPENDED' }, requestId: `b2d${i}` })),
        ]);
        const operator = await dbMain.user.findUnique({ where: { id: f.operator.id } });
        const mark = await outcome(svcMain.markReady({ actor: f.actor, matchId: f.match.id, requestId: `b2m${i}` }));
        runs.push({ assign: assign.ok ? 'ok' : assign.code, deactivate: deactivate.ok ? 'ok' : deactivate.code, operator: operator.status, ready: mark.ok });
        if (operator.status === 'SUSPENDED') expect(mark.ok).toBe(false);
        expect(deactivate.ok).toBe(true);
      }
      console.log('[B2] runs:', JSON.stringify(runs));
    });
  });

  describe('C. partial unique constraint match_assignment_one_active', () => {
    it('a genuine violation carries Prisma P2002 metadata that identifies the MatchAssignment index', async () => {
      const f = await makeFixture('c1');
      const second = await dbMain.user.create({
        data: { email: `op2-${f.tag}@test.local`, passwordHash: PASSWORD_HASH, displayName: 'Second', role: 'SCORING_OPERATOR', status: 'ACTIVE', createdById: f.admin.id },
      });
      await dbMain.matchAssignment.create({ data: { matchId: f.match.id, operatorId: f.operator.id, assignedById: f.admin.id, active: true } });
      const error = await dbMain.matchAssignment.create({ data: { matchId: f.match.id, operatorId: second.id, assignedById: f.admin.id, active: true } }).then(() => null, (e) => e);
      expect(error?.code).toBe('P2002');
      console.log('[C1] MatchAssignment P2002 metadata:', JSON.stringify({
        code: error.code,
        modelName: error.meta?.modelName ?? null,
        targetType: Array.isArray(error.meta?.target) ? 'array' : typeof error.meta?.target,
        target: Array.isArray(error.meta?.target) ? error.meta.target : String(error.meta?.target ?? ''),
      }));
    });

    it('an unrelated unique violation (duplicate account email) is reported with a different target', async () => {
      const f = await makeFixture('c1b');
      const error = await dbMain.user.create({
        data: { email: f.operator.email, passwordHash: PASSWORD_HASH, displayName: 'Dup', role: 'SCORING_OPERATOR', status: 'ACTIVE', createdById: f.admin.id },
      }).then(() => null, (e) => e);
      console.log('[C1b] unrelated P2002 metadata:', JSON.stringify({
        code: error?.code, modelName: error?.meta?.modelName ?? null, target: String(error?.meta?.target ?? ''),
      }));
      expect(error?.code).toBe('P2002');
      expect(error.meta?.modelName).not.toBe('MatchAssignment');
    });

  });

  describe('D. transaction timeout behaviour (no timeout values changed)', () => {
    async function measureBlockedToss(label, holdMs) {
      const f = await makeFixture(label);
      await prepareWithoutAssignment(f);
      const before = await dbMain.toss.findUnique({ where: { matchId: f.match.id } });
      const holder = holdMatchLock(f.match.id, holdMs);
      await sleep(300);
      const started = Date.now();
      const attempt = outcome(svcB.setToss({ actor: f.actor, matchId: f.match.id, input: { winnerTeamId: f.teams[1].id, decision: 'BOWL' }, requestId: label }));
      await holder;
      const result = await attempt;
      const elapsed = Date.now() - started;
      const after = await dbMain.toss.findUnique({ where: { matchId: f.match.id } });
      console.log(`[D] hold ${holdMs} ms: elapsed ${elapsed} ms, result ${result.ok ? 'ok' : `${result.code} (${result.statusCode})`}`);
      return { result, elapsed, before, after };
    }

    it('a lock wait shorter than the transaction timeout completes normally', async () => {
      const { result, elapsed } = await measureBlockedToss('d-short', 2000);
      expect(result.ok).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(1500);
    });

    it('a lock wait longer than the transaction timeout fails without a partial write', async () => {
      const { result, before, after } = await measureBlockedToss('d-long', 7000);
      // The toss write never ran while the lock was held, so the stored toss must be unchanged either way.
      expect(after).toEqual(before);
      expect(result.ok).toBe(false);
    }, 60_000);

    it('records the raw Prisma error when a lock wait exceeds the default interactive timeout', async () => {
      const f = await makeFixture('d-raw');
      const holder = holdMatchLock(f.match.id, 7000);
      await sleep(300);
      const started = Date.now();
      // Default options on purpose: this measures the timeout the application actually runs with.
      const error = await dbB.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Match" WHERE id = ${f.match.id} FOR UPDATE`;
      }).then(() => null, (e) => e);
      const elapsed = Date.now() - started;
      await holder;
      console.log(`[D3] raw error after ${elapsed} ms: code=${error?.code ?? 'none'} message=${String(error?.message ?? '').split('\n')[0].replace(/postgres(ql)?:\/\/\S+/g, '[redacted-url]').slice(0, 120)}`);
      expect(error).not.toBeNull();
    }, 60_000);
  });

  describe('E. atomicity and duplicate assignments', () => {
    it('five concurrent assignments to one match leave exactly one active row and one success audit per success', async () => {
      const f = await makeFixture('e1');
      const operators = [f.operator];
      for (let i = 0; i < 4; i += 1) {
        operators.push(await dbMain.user.create({
          data: { email: `op-e1-${i}-${f.tag}@test.local`, passwordHash: PASSWORD_HASH, displayName: 'Op', role: 'SCORING_OPERATOR', status: 'ACTIVE', createdById: f.admin.id },
        }));
      }
      const serviceStarted = Date.now();
      const results = await Promise.all(operators.map((op, i) => outcome(svcA.assignOperator({ actor: f.actor, matchId: f.match.id, operatorId: op.id, requestId: `e1-${i}` }))));
      console.log(`[E1-DIAG] five service calls settled after ${Date.now() - serviceStarted} ms; verification reads begin next`);
      const successes = results.filter((r) => r.ok).length;
      const codes = results.filter((r) => !r.ok).map((r) => r.code);
      console.log(`[E1] successes ${successes}; failure codes ${JSON.stringify(codes)}`);
      const active = await timedRead('E1 active count', 'concurrency-dbMain', () => dbMain.matchAssignment.count({ where: { matchId: f.match.id, active: true } }));
      const successAudits = (await timedRead('E1 success audit read', 'concurrency-dbMain', () => auditRows('MATCH_ASSIGN_OPERATOR', f.match.id))).filter((r) => r.result === 'SUCCESS').length;
      expect(active).toBeLessThanOrEqual(1);
      expect(successAudits).toBe(successes);
      // History must form one chain: every success replaced exactly the operator the previous success left active.
      const chain = (await timedRead('E1 chain audit read', 'concurrency-dbMain', () => auditRows('MATCH_ASSIGN_OPERATOR', f.match.id)))
        .filter((r) => r.result === 'SUCCESS')
        .sort((x, y) => x.createdAt - y.createdAt);
      for (let i = 1; i < chain.length; i += 1) {
        expect(chain[i].before?.operatorId).toBe(chain[i - 1].after?.operatorId);
      }
      const rows = await timedRead('E1 assignment rows read', 'concurrency-dbMain', () => dbMain.matchAssignment.findMany({ where: { matchId: f.match.id } }));
      expect(rows).toHaveLength(successes);
      expect(rows.filter((r) => !r.active).every((r) => r.unassignedAt !== null)).toBe(true);
      if (chain.length > 0) {
        expect(rows.find((r) => r.active)?.operatorId).toBe(chain[chain.length - 1].after?.operatorId);
      }
      // Contention may refuse some calls, but the scenario must still prove real assignments. MATCH_BUSY is the bounded
      // lock wait refusing a call before it writes anything. An unknown outcome is not acceptable here.
      expect(successes).toBeGreaterThanOrEqual(1);
      expect(codes.every((c) => ['MATCH_BUSY', 'DATABASE_UNAVAILABLE', 'ASSIGNMENT_CONFLICT'].includes(c)), codes.join()).toBe(true);
    }, 120_000);

    it('an assignment whose audit write fails keeps the previous active assignment and writes no history', async () => {
      const f = await makeFixture('e2');
      await prepare(f);
      const second = await dbMain.user.create({
        data: { email: `op-e2-${f.tag}@test.local`, passwordHash: PASSWORD_HASH, displayName: 'Second', role: 'SCORING_OPERATOR', status: 'ACTIVE', createdById: f.admin.id },
      });
      const before = await dbMain.matchAssignment.findMany({ where: { matchId: f.match.id }, orderBy: { id: 'asc' } });
      const auditBefore = await dbMain.auditLog.count();
      await setFault('MATCH_ASSIGN_OPERATOR', true);
      const result = await outcome(svcA.assignOperator({ actor: f.actor, matchId: f.match.id, operatorId: second.id, requestId: 'e2' }));
      await setFault('MATCH_ASSIGN_OPERATOR', false);
      expect(result.ok).toBe(false);
      expect(await dbMain.matchAssignment.findMany({ where: { matchId: f.match.id }, orderBy: { id: 'asc' } })).toEqual(before);
      expect(await dbMain.auditLog.count()).toBe(auditBefore);
      expect((await dbMain.match.findUnique({ where: { id: f.match.id } })).status).toBe('SCHEDULED');
    });

    it('a playing XI whose audit write fails keeps the previous XI and writes no audit record', async () => {
      const f = await makeFixture('e3');
      await prepareWithoutAssignment(f);
      const [a] = f.teams;
      const xiBefore = await dbMain.playingXIEntry.findMany({ where: { matchId: f.match.id, teamId: a.id }, orderBy: { playerId: 'asc' } });
      const auditBefore = await dbMain.auditLog.count();
      await setFault('MATCH_SET_XI', true);
      const result = await outcome(svcA.setPlayingXI({ actor: f.actor, matchId: f.match.id, input: { teamId: a.id, playerIds: f.players[a.id].slice(0, 11) }, requestId: 'e3' }));
      await setFault('MATCH_SET_XI', false);
      expect(result.ok).toBe(false);
      expect(await dbMain.playingXIEntry.findMany({ where: { matchId: f.match.id, teamId: a.id }, orderBy: { playerId: 'asc' } })).toEqual(xiBefore);
      expect(await dbMain.auditLog.count()).toBe(auditBefore);
    });
  });

  describe('F. bounded lock wait and API-level verification against PostgreSQL', () => {
    // Real HTTP through the application, backed by the given Prisma client.
    const makeApp = (client) => createApp({
      config: loadEnv({
        NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET,
        BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000',
      }),
      logger: silent,
      prisma: client,
    });
    const login = async (application, address) => {
      const res = await request(application).post('/api/auth/login').send({ email: address, password: ADMIN_PASSWORD });
      expect(res.status, 'login failed').toBe(200);
      return res.body.accessToken;
    };
    const holdRowLock = (client, sql, holdMs) => client.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(sql);
      await tx.$executeRawUnsafe(`SELECT pg_sleep(${holdMs / 1000})`);
    }, { timeout: holdMs + 30_000 });
    const elapsedSince = (started) => Date.now() - started;

    it('C2 over HTTP: a competing active writer never leaves two active assignments (409 is not reachable while the match lock is held)', async () => {
      const f = await makeFixture('c2-http');
      const second = await dbMain.user.create({
        data: { email: `op3-${f.tag}@test.local`, passwordHash: PASSWORD_HASH, displayName: 'Third', role: 'SCORING_OPERATOR', status: 'ACTIVE', createdById: f.admin.id },
      });
      const application = makeApp(dbA);
      const token = await login(application, f.admin.email);
      await setFault('MatchAssignment.slow', true);
      const attempt = request(application).post(`/api/admin/matches/${f.match.id}/operator`)
        .set('Authorization', `Bearer ${token}`).set('X-Request-Id', `c2http${f.tag.replace(/[^A-Za-z0-9]/g, '')}`)
        .send({ operatorId: f.operator.id }).then((res) => res, (error) => ({ error }));
      try {
        // Wait until the victim's INSERT is visibly sleeping inside the trigger (read-only pg_stat_activity check).
        let sleeping = false;
        for (let i = 0; i < 250 && !sleeping; i += 1) {
          const hits = await dbMain.$queryRawUnsafe(
            `SELECT 1 AS hit FROM pg_stat_activity WHERE state = 'active' AND query ILIKE '%insert%MatchAssignment%' AND pid <> pg_backend_pid()`,
          );
          sleeping = hits.length > 0;
          if (!sleeping) await sleep(20);
        }
        expect(sleeping, 'the victim insert never reached the slow trigger').toBe(true);
      } finally {
        await setFault('MatchAssignment.slow', false);
      }
      // The competing writer does not take the match lock. Its foreign-key check waits on the victim, so the two
      // inserts can deadlock; PostgreSQL then aborts one side. Either outcome is acceptable, duplicates are not.
      const competing = await dbB.matchAssignment.create({ data: { matchId: f.match.id, operatorId: second.id, assignedById: f.admin.id, active: true } })
        .then(() => null, (e) => e);
      const res = await attempt;
      if (res.error) recentOutcomes.push(sanitizeError(res.error));
      if (competing) recentOutcomes.push(sanitizeError(competing));
      console.log(`[C2-HTTP] victim status ${res.status} code ${res.body?.error?.code ?? 'none'}; competing ${competing ? sanitizeError(competing).sqlstate ?? sanitizeError(competing).name : 'committed'}`);
      expect(res.status === 201 || res.status === 500, `unexpected status ${res.status}`).toBe(true);
      const active = await dbMain.matchAssignment.findMany({ where: { matchId: f.match.id, active: true } });
      expect(active.length).toBeLessThanOrEqual(1);
      expect(await auditRows('MATCH_ASSIGN_OPERATOR', f.match.id).then((rows) => rows.filter((r) => r.result === 'SUCCESS').length)).toBe(res.status === 201 ? 1 : 0);
    }, 120_000);

    it('an unrelated unique violation on AuditLog is NOT reported as ASSIGNMENT_CONFLICT (test-only partial unique index)', async () => {
      const f = await makeFixture('p2002-http');
      const requestId = `pu-${f.tag.replace(/[^A-Za-z0-9]/g, '')}`;
      await dbMain.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS kb_p5c_probe_req ON "AuditLog"("requestId", "action") WHERE "requestId" LIKE 'pu-%'`);
      await dbMain.auditLog.create({ data: { action: 'MATCH_ASSIGN_OPERATOR', targetType: 'Match', targetId: f.match.id, result: 'SUCCESS', requestId } });
      const application = makeApp(dbA);
      const token = await login(application, f.admin.email);
      const res = await request(application).post(`/api/admin/matches/${f.match.id}/operator`)
        .set('Authorization', `Bearer ${token}`).set('X-Request-Id', requestId)
        .send({ operatorId: f.operator.id });
      console.log(`[P2002-HTTP] status ${res.status} code ${res.body?.error?.code ?? 'none'}`);
      expect(res.status).toBe(500);
      expect(res.body.error.code).not.toBe('ASSIGNMENT_CONFLICT');
      expect(await dbMain.matchAssignment.count({ where: { matchId: f.match.id } })).toBe(0);
      // Same setup at the service layer: the raw Prisma error must name AuditLog, which proves the 500 came from the audit unique index.
      const raw = await outcome(svcA.assignOperator({ actor: f.actor, matchId: f.match.id, operatorId: f.operator.id, requestId }));
      console.log(`[P2002-SVC] ${JSON.stringify(raw.sanitized ?? null)}`);
      expect(raw.sanitized?.code).toBe('P2002');
      expect(raw.sanitized?.prismaModelName).toBe('AuditLog');
    }, 120_000);

    it('MATCH_BUSY: a contended match returns 409 within the bound, and nothing changes', async () => {
      const f = await makeFixture('busy-match');
      await prepare(f);
      const tossBefore = await dbMain.toss.findUnique({ where: { matchId: f.match.id } });
      const holder = holdRowLock(dbA, `SELECT id FROM "Match" WHERE id = '${f.match.id}' FOR UPDATE`, 6000);
      await sleep(300);
      const started = Date.now();
      const result = await outcome(svcB.setToss({ actor: f.actor, matchId: f.match.id, input: { winnerTeamId: f.teams[1].id, decision: 'BOWL' }, requestId: 'f1' }));
      const elapsed = elapsedSince(started);
      await holder;
      console.log(`[F1] MATCH_BUSY check: elapsed ${elapsed} ms, result ${result.ok ? 'ok' : `${result.code} (${result.statusCode})`}`);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('MATCH_BUSY');
      expect(result.statusCode).toBe(409);
      expect(elapsed).toBeGreaterThanOrEqual(1500);
      expect(elapsed).toBeLessThan(4500);
      expect(await dbMain.toss.findUnique({ where: { matchId: f.match.id } })).toEqual(tossBefore);
      expect(await auditRows('MATCH_SET_TOSS', f.match.id)).toHaveLength(0);
    }, 60_000);

    it('OPERATOR_BUSY: a contended operator returns 409 within the bound, with no assignment and no audit', async () => {
      const f = await makeFixture('busy-operator');
      await prepareWithoutAssignment(f);
      const holder = holdRowLock(dbA, `SELECT id FROM "User" WHERE id = '${f.operator.id}' FOR UPDATE`, 6000);
      await sleep(300);
      const started = Date.now();
      const result = await outcome(svcB.assignOperator({ actor: f.actor, matchId: f.match.id, operatorId: f.operator.id, requestId: 'f2' }));
      const elapsed = elapsedSince(started);
      await holder;
      console.log(`[F2] OPERATOR_BUSY check: elapsed ${elapsed} ms, result ${result.ok ? 'ok' : `${result.code} (${result.statusCode})`}`);
      expect(result.code).toBe('OPERATOR_BUSY');
      expect(result.statusCode).toBe(409);
      expect(elapsed).toBeLessThan(4500);
      expect(await dbMain.matchAssignment.count({ where: { matchId: f.match.id } })).toBe(0);
      expect(await auditRows('MATCH_ASSIGN_OPERATOR', f.match.id)).toHaveLength(0);
    }, 60_000);

    it('an unrelated 55P03 from a domain statement is not MATCH_BUSY: the match lock was taken, the XI delete timed out, all rolled back', async () => {
      const f = await makeFixture('domain-timeout');
      await prepare(f);
      const [a] = f.teams;
      const xiBefore = await dbMain.playingXIEntry.findMany({ where: { matchId: f.match.id, teamId: a.id }, orderBy: { playerId: 'asc' } });
      const holder = holdRowLock(dbA, `SELECT "playerId" FROM "PlayingXIEntry" WHERE "matchId" = '${f.match.id}' AND "teamId" = '${a.id}' FOR UPDATE`, 6000);
      await sleep(300);
      const result = await outcome(svcB.setPlayingXI({ actor: f.actor, matchId: f.match.id, input: { teamId: a.id, playerIds: f.players[a.id].slice(0, 11) }, requestId: 'f3' }));
      await holder;
      console.log(`[F3] domain timeout result: ${result.ok ? 'ok' : `${result.code ?? 'raw'} sqlstate=${result.sanitized?.sqlstate ?? 'none'}`}`);
      expect(result.ok).toBe(false);
      expect(result.code).not.toBe('MATCH_BUSY');
      expect(result.sanitized?.sqlstate).toBe('55P03');
      expect(await dbMain.playingXIEntry.findMany({ where: { matchId: f.match.id, teamId: a.id }, orderBy: { playerId: 'asc' } })).toEqual(xiBefore);
      expect(await auditRows('MATCH_SET_XI', f.match.id)).toHaveLength(0);
    }, 60_000);

    it('uncontended requests still succeed with the bound set', async () => {
      const f = await makeFixture('free-match');
      await prepare(f);
      const result = await outcome(svcMain.setToss({ actor: f.actor, matchId: f.match.id, input: { winnerTeamId: f.teams[1].id, decision: 'BOWL' }, requestId: 'f4' }));
      expect(result.ok).toBe(true);
      expect(await auditRows('MATCH_SET_TOSS', f.match.id)).toHaveLength(1);
    });
  });

  describe('G. suspension and squad races', () => {
    it('suspending the operator of a READY match un-readies it in the same transaction', async () => {
      const f = await makeFixture('g1');
      await prepare(f);
      await svcMain.markReady({ actor: f.actor, matchId: f.match.id, requestId: 'g1' });
      await svcMain.updateOperator({ actor: f.actor, id: f.operator.id, input: { status: 'SUSPENDED' }, requestId: 'g1' });
      expect((await dbMain.match.findUnique({ where: { id: f.match.id } })).status).toBe('SCHEDULED');
      expect(await dbMain.matchStatusHistory.count({ where: { matchId: f.match.id, reason: 'operator suspended' } })).toBe(1);
    });

    it('mark-ready racing a suspension never deadlocks and never leaves READY with a suspended operator', async () => {
      const seen = new Set();
      for (let i = 0; i < 12; i += 1) {
        const f = await makeFixture(`g2-${i}`);
        await prepare(f);
        const ready = () => outcome(svcA.markReady({ actor: f.actor, matchId: f.match.id, requestId: `g2r${i}` }));
        const suspend = () => outcome(svcB.updateOperator({ actor: f.actor, id: f.operator.id, input: { status: 'SUSPENDED' }, requestId: `g2s${i}` }));
        const stagger = i % 4;
        const [r, s] = i % 2 === 0
          ? await Promise.all([ready(), sleep(stagger).then(suspend)])
          : (await Promise.all([suspend(), sleep(stagger).then(ready)])).reverse();
        // OPERATOR_BUSY is the documented refusal when the match became READY after its lock could be ordered safely.
        expect(['ok', 'MATCH_NOT_READY']).toContain(r.ok ? 'ok' : r.code);
        expect(['ok', 'OPERATOR_BUSY']).toContain(s.ok ? 'ok' : s.code);
        const match = await dbMain.match.findUnique({ where: { id: f.match.id } });
        const operator = await dbMain.user.findUnique({ where: { id: f.operator.id } });
        expect(match.status === 'READY' && operator.status === 'SUSPENDED').toBe(false);
        seen.add(`${r.ok ? 'ready' : r.code}+${s.ok ? 'suspended' : s.code}`);
      }
      console.log('[G2] outcomes:', [...seen].join(', '));
    }, 60_000);

    it('removing a squad player waits for an in-flight playing XI, then refuses', async () => {
      const f = await makeFixture('g3');
      const [a] = f.teams;
      const squad = await dbMain.squad.findFirst({ where: { tournamentId: f.tournament.id, teamId: a.id } });
      const playerId = f.players[a.id][0];
      // Stands in for setPlayingXI: holds the squad share lock while it writes the entry.
      const holder = dbA.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Squad" WHERE id = ${squad.id} FOR SHARE`;
        await tx.playingXIEntry.create({ data: { matchId: f.match.id, teamId: a.id, playerId } });
        await sleep(700);
      });
      await sleep(200);
      const removal = await outcome(svcB.removeSquadPlayer({ actor: f.actor, squadId: squad.id, playerId, requestId: 'g3' }));
      await holder;
      expect(removal.code).toBe('PLAYER_IN_PLAYING_XI');
      expect(await dbMain.squadPlayer.count({ where: { squadId: squad.id, playerId } })).toBe(1);
    });

    it('a playing XI and a squad removal racing never leave an XI player outside the squad', async () => {
      for (let i = 0; i < 6; i += 1) {
        const f = await makeFixture(`g4-${i}`);
        const [a] = f.teams;
        const squad = await dbMain.squad.findFirst({ where: { tournamentId: f.tournament.id, teamId: a.id } });
        const ids = f.players[a.id];
        const [xi, removal] = await Promise.all([
          outcome(svcA.setPlayingXI({ actor: f.actor, matchId: f.match.id, input: { teamId: a.id, playerIds: ids }, requestId: `g4x${i}` })),
          sleep(i * 2).then(() => outcome(svcB.removeSquadPlayer({ actor: f.actor, squadId: squad.id, playerId: ids[10], requestId: `g4r${i}` }))),
        ]);
        expect(xi.ok).not.toBe(removal.ok); // exactly one side wins
        const inXI = await dbMain.playingXIEntry.count({ where: { matchId: f.match.id, playerId: ids[10] } });
        const inSquad = await dbMain.squadPlayer.count({ where: { squadId: squad.id, playerId: ids[10] } });
        expect(inXI <= inSquad).toBe(true);
      }
    }, 60_000);
  });
});
