import { describe, it, expect } from 'vitest';
import pino from 'pino';
import { createFakePrisma } from './helpers/fakePrisma.js';
import { createAuthService } from '../src/services/auth.service.js';
import { createTokenService } from '../src/security/tokens.js';
import { createPasswordService } from '../src/security/password.js';
import { createAuditService } from '../src/services/audit.service.js';
import { createPgRotate } from '../src/repositories/refreshRotation.js';
import { withConnectionRetry, isTransientConnectionError, MAX_ATTEMPTS, BASE_DELAY_MS } from '../src/repositories/connectionRetry.js';
import { AppError } from '../src/utils/AppError.js';

const PASSWORD = 'correct-horse-battery';
const noSleep = async () => {};
const p1001 = () => Object.assign(new Error("Can't reach database server"), { name: 'PrismaClientKnownRequestError', code: 'P1001' });

function harness({ plan = (attempt, args, real) => real(args) } = {}) {
  const prisma = createFakePrisma();
  const lines = [];
  const logger = pino({ level: 'info' }, { write: (s) => lines.push(s) });
  const tokens = createTokenService({ jwtSecret: 'j'.repeat(40), refreshSecret: 'r'.repeat(40), accessTtl: '15m', refreshTtl: '7d' });
  const real = createPgRotate(prisma);
  const rotations = { calls: 0 };
  // plan(attempt, args, real) decides the behaviour of each rotation attempt.
  const rotate = (args) => {
    rotations.calls += 1;
    return plan(rotations.calls, args, real);
  };
  const auth = createAuthService({
    prisma,
    passwords: createPasswordService({ rounds: 10 }),
    tokens,
    audit: createAuditService(prisma),
    logger,
    rotate,
    retry: { sleep: noSleep, random: () => 0 },
  });
  return { prisma, auth, logger, lines, rotations };
}

async function loggedIn(env, email) {
  await env.auth.register({ email, password: PASSWORD, displayName: 'Retry', requestId: 'r' });
  const { refreshToken } = await env.auth.login({ email, password: PASSWORD, requestId: 'r' });
  return refreshToken;
}

describe('connection retry: policy', () => {
  it('classifies only connection codes as transient', () => {
    expect(isTransientConnectionError({ code: 'P1001' })).toBe(true);
    expect(isTransientConnectionError({ code: 'P1002' })).toBe(true);
    expect(isTransientConnectionError({ code: 'P1017' })).toBe(true);
    expect(isTransientConnectionError({ code: 'P2002' })).toBe(false);
    expect(isTransientConnectionError({ code: 'P2025' })).toBe(false);
    expect(isTransientConnectionError(new Error('plain'))).toBe(false);
    expect(isTransientConnectionError(new AppError(401, 'SESSION_INVALID', 'x'))).toBe(false);
  });

  it('never retries a non-connection error', async () => {
    let calls = 0;
    await expect(withConnectionRetry(async () => { calls += 1; throw Object.assign(new Error('dup'), { code: 'P2002' }); }, { sleep: noSleep }))
      .rejects.toMatchObject({ code: 'P2002' });
    expect(calls).toBe(1);
  });

  it('uses at most three attempts with bounded, increasing, jittered backoff', async () => {
    const delays = [];
    await expect(withConnectionRetry(async () => { throw p1001(); }, {
      sleep: async (ms) => delays.push(ms), random: () => 0.99,
    })).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE', statusCode: 503 });
    expect(MAX_ATTEMPTS).toBe(3);
    expect(delays).toHaveLength(MAX_ATTEMPTS - 1);
    expect(delays[0]).toBeGreaterThanOrEqual(BASE_DELAY_MS);
    expect(delays[1]).toBeGreaterThan(delays[0]);
    expect(delays[1]).toBeLessThanOrEqual(BASE_DELAY_MS * 4 + BASE_DELAY_MS);
  });
});

describe('connection retry: refresh behaviour', () => {
  it('1. P1001 on the first attempt, then success: one successor, correct response', async () => {
    const env = harness({ plan: (attempt, args, real) => {
      if (attempt === 1) throw p1001(); // failed before execution
      return real(args);
    } });
    const refreshToken = await loggedIn(env, 'one@example.com');
    const next = await env.auth.refresh({ refreshToken, requestId: 'r' });
    expect(next.accessToken).toBeTruthy();
    expect(env.rotations.calls).toBe(2);
    expect(env.prisma.refreshToken.rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
  });

  it('2. P1001 on all attempts: DATABASE_UNAVAILABLE, nothing rotated, session intact', async () => {
    const env = harness({ plan: () => { throw p1001(); } });
    const refreshToken = await loggedIn(env, 'all@example.com');
    const before = env.prisma.refreshToken.rows.map((r) => ({ ...r }));
    await expect(env.auth.refresh({ refreshToken, requestId: 'r' })).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE', statusCode: 503 });
    expect(env.rotations.calls).toBe(MAX_ATTEMPTS);
    expect(env.prisma.refreshToken.rows).toEqual(before);
  });

  it('3. a non-connection database error is not retried and reaches the caller unchanged', async () => {
    const env = harness({ plan: () => { throw Object.assign(new Error('constraint'), { code: 'P2002' }); } });
    const refreshToken = await loggedIn(env, 'nonretry@example.com');
    await expect(env.auth.refresh({ refreshToken, requestId: 'r' })).rejects.toMatchObject({ code: 'P2002' });
    expect(env.rotations.calls).toBe(1);
  });

  it('4-5. lost response after a committed rotation: retry recognises it, issues nothing, keeps the session', async () => {
    const env = harness({ plan: (attempt, args, real) => {
      if (attempt === 1) {
        real(args); // the rotation COMMITS on the database...
        throw p1001(); // ...but the response is lost before the application sees it.
      }
      return real(args);
    } });
    const refreshToken = await loggedIn(env, 'lost@example.com');
    const err = await env.auth.refresh({ refreshToken, requestId: 'r' }).catch((e) => e);
    // The retry finds the old token rotated, with its successor live: a double-submit, not theft.
    expect(err.code).toBe('SESSION_ROTATING');
    expect(env.rotations.calls).toBe(2);
    // 6. No duplicate successor: exactly one successor exists, and exactly one live token.
    expect(env.prisma.refreshToken.rows).toHaveLength(2);
    expect(env.prisma.refreshToken.rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
    // 7. No accidental family revocation, and no reuse audit record.
    expect(env.prisma.auditLog.rows.some((r) => r.action === 'AUTH_REFRESH_REUSE')).toBe(false);
  });

  it('8. exhaustion is reported as DATABASE_UNAVAILABLE and logged with the attempt count, without connection details', async () => {
    const env = harness({ plan: () => { throw p1001(); } });
    const refreshToken = await loggedIn(env, 'exhaust@example.com');
    await expect(env.auth.refresh({ refreshToken, requestId: 'r' })).rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE' });
    const warnings = env.lines.map((l) => JSON.parse(l)).filter((l) => l.msg === 'database connection attempt failed');
    expect(warnings).toHaveLength(MAX_ATTEMPTS);
    expect(warnings[warnings.length - 1].exhausted).toBe(true);
    expect(warnings.every((w) => w.code === 'P1001' && w.requestId === 'r')).toBe(true);
    expect(env.lines.join('')).not.toMatch(/postgresql:\/\//);
  });

  it('retry rebuilds nothing: every attempt receives the same successor id, hash, family and timestamp', async () => {
    const seen = [];
    const env = harness({ plan: (attempt, args, real) => {
      seen.push({ successorId: args.successorId, tokenHash: args.tokenHash, familyId: args.familyId, now: args.now.getTime() });
      if (attempt < 2) throw p1001();
      return real(args);
    } });
    const refreshToken = await loggedIn(env, 'same@example.com');
    await env.auth.refresh({ refreshToken, requestId: 'r' });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
  });
});

describe('concurrent refresh: 5, 10 and 25 simultaneous requests', () => {
  for (const width of [5, 10, 25]) {
    it(`${width} simultaneous refreshes: one successor, the rest SESSION_ROTATING, no revocation`, async () => {
      const env = harness();
      const refreshToken = await loggedIn(env, `width${width}@example.com`);
      const started = Date.now();
      const results = await Promise.allSettled(
        Array.from({ length: width }, () => env.auth.refresh({ refreshToken, requestId: 'r' })),
      );
      const elapsed = Date.now() - started;
      const ok = results.filter((r) => r.status === 'fulfilled');
      const codes = results.filter((r) => r.status === 'rejected').map((r) => r.reason.code);
      expect(ok).toHaveLength(1);
      expect(codes.every((c) => c === 'SESSION_ROTATING')).toBe(true);
      expect(codes).toHaveLength(width - 1);
      expect(env.prisma.refreshToken.rows).toHaveLength(2);
      expect(new Set(env.prisma.refreshToken.rows.map((r) => r.tokenHash)).size).toBe(2);
      expect(env.prisma.refreshToken.rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
      expect(env.prisma.auditLog.rows.some((r) => r.action === 'AUTH_REFRESH_REUSE')).toBe(false);
      expect(elapsed).toBeLessThan(15_000);
    });
  }
});

describe('retry codes and HTTP exhaustion', () => {
  for (const code of ['P1002', 'P1017']) {
    it(`${code} is retried and then succeeds`, async () => {
      const env = harness({ plan: (attempt, args, real) => {
        if (attempt === 1) throw Object.assign(new Error('connection problem'), { name: 'PrismaClientKnownRequestError', code });
        return real(args);
      } });
      const refreshToken = await loggedIn(env, `code-${code}@example.com`);
      const next = await env.auth.refresh({ refreshToken, requestId: 'r' });
      expect(next.accessToken).toBeTruthy();
      expect(env.rotations.calls).toBe(2);
      expect(env.prisma.refreshToken.rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
    });
  }

  /** Makes each $transaction call fail as planned: 'before' it starts, 'after' it commits, or not at all. */
  function failTransactions(prisma, plan) {
    const real = prisma.$transaction.bind(prisma);
    const calls = { count: 0 };
    prisma.$transaction = async (fn) => {
      const step = plan[calls.count];
      calls.count += 1;
      if (step === 'before') throw p1001();
      const result = await real(fn);
      if (step === 'after') throw p1001();
      return result;
    };
    return calls;
  }

  it('sign-in survives a connection that fails before the session is saved, and creates one session', async () => {
    const env = harness();
    await env.auth.register({ email: 'signin@example.com', password: PASSWORD, displayName: 'Retry', requestId: 'r' });
    const find = env.prisma.user.findUnique;
    let lookups = 0;
    env.prisma.user.findUnique = async (args) => { lookups += 1; if (lookups === 1) throw p1001(); return find(args); };
    const calls = failTransactions(env.prisma, ['before']);
    expect((await env.auth.login({ email: 'signin@example.com', password: PASSWORD, requestId: 'r' })).accessToken).toBeTruthy();
    expect([lookups, calls.count]).toEqual([2, 2]);
    expect(env.prisma.refreshToken.rows).toHaveLength(1);
  });

  it('sign-in reports a lost connection as 503, never as a server fault, and does not repeat a save that may have worked', async () => {
    const env = harness();
    await env.auth.register({ email: 'lost@example.com', password: PASSWORD, displayName: 'Retry', requestId: 'r' });
    const signIn = () => env.auth.login({ email: 'lost@example.com', password: PASSWORD, requestId: 'r' });
    let calls = failTransactions(env.prisma, ['after']);
    await expect(signIn()).rejects.toMatchObject({ statusCode: 503, code: 'DATABASE_OUTCOME_UNKNOWN' });
    expect(calls.count).toBe(1);
    calls = failTransactions(env.prisma, ['before', 'before', 'before']);
    await expect(signIn()).rejects.toMatchObject({ statusCode: 503, code: 'DATABASE_UNAVAILABLE' });
    expect(calls.count).toBe(3);
    await expect(env.auth.login({ email: 'lost@example.com', password: 'wrong-password-here', requestId: 'r' })).rejects.toMatchObject({ statusCode: 401 });
  });

  it('retry exhaustion over HTTP returns 503 DATABASE_UNAVAILABLE and keeps the refresh cookie', async () => {
    const { loadEnv } = await import('../src/config/env.js');
    const { createApp } = await import('../src/app.js');
    const request = (await import('supertest')).default;
    const prisma = createFakePrisma();
    const app = createApp({
      config: loadEnv({ NODE_ENV: 'test', JWT_SECRET: 'j'.repeat(40), REFRESH_TOKEN_SECRET: 'r'.repeat(40), BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000' }),
      logger: pino({ level: 'silent' }),
      prisma,
    });
    await request(app).post('/api/auth/register').send({ email: 'http503@example.com', password: PASSWORD, displayName: 'Http Five' }).expect(202);
    const login = await request(app).post('/api/auth/login').send({ email: 'http503@example.com', password: PASSWORD }).expect(200);
    const cookie = (login.headers['set-cookie'] ?? []).find((c) => c.startsWith('kb_refresh=')).split(';')[0];

    // Every rotation attempt fails with a connection error before anything executes.
    prisma.$queryRaw = async () => { throw p1001(); };
    const res = await request(app).post('/api/auth/refresh').set({ 'X-Krikbuzz-Client': 'web' }).set('Cookie', cookie);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('DATABASE_UNAVAILABLE');
    expect((res.headers['set-cookie'] ?? []).join(';')).not.toMatch(/kb_refresh=;/);
  });
});
