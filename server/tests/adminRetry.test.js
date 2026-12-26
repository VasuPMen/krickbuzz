import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import pino from 'pino';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { createFakePrisma } from './helpers/fakePrisma.js';
import { bootstrapSuperAdmin } from '../src/services/bootstrap.service.js';
import { createPasswordService } from '../src/security/password.js';
import { runSafeTransaction, isTransientConnectionError, MAX_ATTEMPTS } from '../src/repositories/connectionRetry.js';

const PASSWORD = 'correct-horse-battery';
const noSleep = async () => {};
const err = (code, message = `Prisma ${code}`) => Object.assign(new Error(message), { name: 'PrismaClientKnownRequestError', code });
const P1001 = () => err('P1001', "Can't reach database server");
const P1017 = () => err('P1017', 'Server has closed the connection.');
const P2028_NOT_STARTED = () => err('P2028', 'Transaction API error: Unable to start a transaction in the given time.');
const P2028_EXPIRED = () => err('P2028', 'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction.');
const P2002 = () => err('P2002', 'Unique constraint failed');

/**
 * Fault plan for $transaction, one entry per call:
 * - { before }: throw before the body runs (the transaction never started).
 * - { after }: run the body and let it commit, then throw (the outcome is unknown to the caller).
 */
function planTransactions(prisma, plan) {
  const real = prisma.$transaction.bind(prisma);
  const calls = { n: 0 };
  prisma.$transaction = async (fn, opts) => {
    const step = plan[calls.n] ?? {};
    calls.n += 1;
    if (step.before) throw step.before();
    if (step.after) {
      await real(fn, opts);
      throw step.after();
    }
    return real(fn, opts);
  };
  return calls;
}

describe('safe transaction retries (writes)', () => {
  it('classifies only connection codes as transient', () => {
    expect(isTransientConnectionError(P1001())).toBe(true);
    expect(isTransientConnectionError(P1017())).toBe(true);
    expect(isTransientConnectionError(P2002())).toBe(false);
  });

  it('retries a transaction that never started, and the body runs exactly once', async () => {
    const prisma = createFakePrisma();
    let bodies = 0;
    prisma.$transaction = (() => {
      const real = prisma.$transaction.bind(prisma);
      let first = true;
      return async (fn, opts) => {
        if (first) { first = false; throw P2028_NOT_STARTED(); }
        return real(async (tx) => { bodies += 1; return fn(tx); }, opts);
      };
    })();
    const result = await runSafeTransaction(prisma, async (tx) => tx.user.create({ data: { email: 'once@example.com', passwordHash: 'x', displayName: 'Once', role: 'USER' } }), { sleep: noSleep, random: () => 0 });
    expect(result.email).toBe('once@example.com');
    expect(bodies).toBe(1);
    expect(prisma.user.rows).toHaveLength(1);
  });

  it('gives up after three attempts when the transaction never starts, with no side effects', async () => {
    const prisma = createFakePrisma();
    const calls = planTransactions(prisma, [{ before: P1001 }, { before: P1001 }, { before: P1001 }]);
    await expect(runSafeTransaction(prisma, async (tx) => tx.user.create({ data: { email: 'never@example.com', passwordHash: 'x', displayName: 'N', role: 'USER' } }), { sleep: noSleep, random: () => 0 }))
      .rejects.toMatchObject({ code: 'DATABASE_UNAVAILABLE', statusCode: 503 });
    expect(calls.n).toBe(MAX_ATTEMPTS);
    expect(prisma.user.rows).toHaveLength(0);
  });

  it('treats a connection loss after the body ran as ambiguous: reports it and never repeats the body', async () => {
    const prisma = createFakePrisma();
    let bodies = 0;
    const calls = planTransactions(prisma, [{ after: P1017 }]);
    await expect(runSafeTransaction(prisma, async (tx) => { bodies += 1; return tx.user.create({ data: { email: 'amb@example.com', passwordHash: 'x', displayName: 'Amb', role: 'USER' } }); }, { sleep: noSleep, random: () => 0 }))
      .rejects.toMatchObject({ code: 'DATABASE_OUTCOME_UNKNOWN', statusCode: 503 });
    expect(calls.n).toBe(1);
    expect(bodies).toBe(1);
    expect(prisma.user.rows.filter((u) => u.email === 'amb@example.com')).toHaveLength(1);
  });

  it('treats an expired transaction after its body started as ambiguous, not as a safe retry', async () => {
    const prisma = createFakePrisma();
    const calls = planTransactions(prisma, [{ after: P2028_EXPIRED }]);
    await expect(runSafeTransaction(prisma, async (tx) => tx.user.create({ data: { email: 'exp@example.com', passwordHash: 'x', displayName: 'Exp', role: 'USER' } }), { sleep: noSleep, random: () => 0 }))
      .rejects.toMatchObject({ code: 'DATABASE_OUTCOME_UNKNOWN' });
    expect(calls.n).toBe(1);
  });

  it('treats any P2028 after the body started as ambiguous, even when Prisma words it differently', async () => {
    const prisma = createFakePrisma();
    const calls = planTransactions(prisma, [{ after: () => err('P2028', 'Transaction API error: Transaction not found.') }]);
    await expect(runSafeTransaction(prisma, async (tx) => tx.user.create({ data: { email: "nf@example.com", passwordHash: 'x', displayName: 'Nf', role: 'USER' } }), { sleep: noSleep, random: () => 0 }))
      .rejects.toMatchObject({ code: 'DATABASE_OUTCOME_UNKNOWN' });
    expect(calls.n).toBe(1);
  });

  it('does not retry an ordinary application error from the body; it propagates unchanged', async () => {
    const prisma = createFakePrisma();
    const calls = planTransactions(prisma, [{}]);
    await expect(runSafeTransaction(prisma, async () => { throw P2002(); }, { sleep: noSleep, random: () => 0 }))
      .rejects.toMatchObject({ code: 'P2002' });
    expect(calls.n).toBe(1);
  });
});

describe('Admin routes: retries, duplicate prevention and logging', () => {
  let prisma;
  let app;
  let lines;
  let adminToken;

  beforeEach(async () => {
    prisma = createFakePrisma();
    lines = [];
    app = createApp({
      config: loadEnv({ NODE_ENV: 'test', JWT_SECRET: 'j'.repeat(40), REFRESH_TOKEN_SECRET: 'r'.repeat(40), BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000' }),
      logger: pino({ level: 'info' }, { write: (s) => lines.push(s) }),
      prisma,
    });
    await bootstrapSuperAdmin({ prisma, email: 'root@example.com', password: PASSWORD, passwords: createPasswordService({ rounds: 10 }) });
    const root = await request(app).post('/api/auth/login').send({ email: 'root@example.com', password: PASSWORD });
    await request(app).post('/api/super-admin/admins').set('Authorization', `Bearer ${root.body.accessToken}`)
      .send({ email: 'admin@example.com', password: PASSWORD, displayName: 'Admin Ann' }).expect(201);
    adminToken = (await request(app).post('/api/auth/login').send({ email: 'admin@example.com', password: PASSWORD })).body.accessToken;
  });

  const createOp = (email) => request(app).post('/api/admin/operators')
    .set('Authorization', `Bearer ${adminToken}`).send({ email, password: PASSWORD, displayName: 'Op Name' });

  it('an operator creation that never started is retried once and creates exactly one account', async () => {
    const calls = planTransactions(prisma, [{ before: P2028_NOT_STARTED }]);
    const res = await createOp('op-retry@example.com');
    expect(res.status).toBe(201);
    expect(calls.n).toBe(2);
    expect(prisma.user.rows.filter((u) => u.email === 'op-retry@example.com')).toHaveLength(1);
  });

  it('an operator creation that exhausts its attempts before starting returns 503 and creates nothing', async () => {
    const calls = planTransactions(prisma, [{ before: P1001 }, { before: P1001 }, { before: P1001 }]);
    const res = await createOp('op-exhaust@example.com');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('DATABASE_UNAVAILABLE');
    expect(calls.n).toBe(MAX_ATTEMPTS);
    expect(prisma.user.rows.some((u) => u.email === 'op-exhaust@example.com')).toBe(false);
  });

  it('an ambiguous operator creation returns 503 DATABASE_OUTCOME_UNKNOWN; the retry-free state has one account and a repeat is refused', async () => {
    const calls = planTransactions(prisma, [{ after: P1017 }]);
    const res = await createOp('op-ambiguous@example.com');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('DATABASE_OUTCOME_UNKNOWN');
    expect(calls.n).toBe(1);
    expect(prisma.user.rows.filter((u) => u.email === 'op-ambiguous@example.com')).toHaveLength(1);
    // A later explicit repeat by the client is refused rather than duplicating the account.
    const repeat = await createOp('op-ambiguous@example.com');
    expect(repeat.status).toBe(409);
    expect(prisma.user.rows.filter((u) => u.email === 'op-ambiguous@example.com')).toHaveLength(1);
  });

  it('a duplicate email is refused once and is not retried', async () => {
    await createOp('dup@example.com').expect(201);
    const calls = planTransactions(prisma, [{}]);
    const res = await createOp('dup@example.com');
    expect(res.status).toBe(409);
    expect(calls.n).toBe(0);
  });

  it('a deactivation that never started is retried once and the status change is applied once', async () => {
    const op = (await createOp('deact-retry@example.com')).body;
    const calls = planTransactions(prisma, [{ before: P1001 }]);
    const res = await request(app).patch(`/api/admin/operators/${op.id}`).set('Authorization', `Bearer ${adminToken}`).send({ status: 'SUSPENDED' });
    expect(res.status).toBe(200);
    expect(calls.n).toBe(2);
    expect(prisma.auditLog.rows.filter((r) => r.action === 'OPERATOR_DEACTIVATE' && r.targetId === op.id)).toHaveLength(1);
  });

  it('a read that hits a transient connection error is retried and then succeeds', async () => {
    let attempts = 0;
    const original = prisma.tournament.findMany;
    prisma.tournament.findMany = async (args) => {
      attempts += 1;
      if (attempts === 1) throw P1001();
      return original(args);
    };
    const res = await request(app).get('/api/admin/tournaments').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(attempts).toBe(2);
  });

  it('a read that keeps failing returns 503 DATABASE_UNAVAILABLE without exposing connection details', async () => {
    prisma.tournament.findMany = async () => { throw P1001(); };
    const res = await request(app).get('/api/admin/tournaments').set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('DATABASE_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toMatch(/postgresql|neon|host/i);
  });

  it('retry logs are structured with code, attempt and outcome, and contain no connection details', async () => {
    const calls = planTransactions(prisma, [{ before: P2028_NOT_STARTED }]);
    await createOp('log-check@example.com').expect(201);
    expect(calls.n).toBe(2);
    const events = lines.map((l) => JSON.parse(l)).filter((l) => l.msg === 'database retry');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ scope: 'admin-ops', code: 'P2028', attempt: 1, exhausted: false, kind: 'write', outcome: 'not_started' });
    expect(lines.join('')).not.toMatch(/postgresql:\/\//);
  });

  it('a read before the transaction (duplicate-email check) is retried, so the write still happens once', async () => {
    let lookups = 0;
    const original = prisma.user.findUnique;
    prisma.user.findUnique = async (args) => {
      lookups += 1;
      if (lookups === 1) throw P1001();
      return original.call(prisma.user, args);
    };
    const res = await createOp('pre-read@example.com');
    expect(res.status).toBe(201);
    expect(lookups).toBeGreaterThanOrEqual(2);
    expect(prisma.user.rows.filter((u) => u.email === 'pre-read@example.com')).toHaveLength(1);
  });
});
