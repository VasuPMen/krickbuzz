import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import pino from 'pino';
import { Prisma } from '@prisma/client';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';

// Authentication against a real PostgreSQL database. Runs ONLY when TEST_DATABASE_URL is set,
// and must point at a disposable branch. It never reads DATABASE_URL.
const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const silent = pino({ level: 'silent' });
const PASSWORD = 'correct-horse-battery';
const CLIENT = { 'X-Krikbuzz-Client': 'web' };

function cookieFrom(res) {
  const entry = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('kb_refresh='));
  return entry ? entry.split(';')[0] : null;
}

describeDb('auth against PostgreSQL (disposable test database)', () => {
  let db;
  let app;
  const tag = `a${Date.now()}`;
  const email = (name) => `${name}-${tag}@test.local`;

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    const config = loadEnv({
      NODE_ENV: 'test',
      JWT_SECRET: process.env.TEST_JWT_SECRET,
      REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET,
      BCRYPT_ROUNDS: '10',
      AUTH_RATE_LIMIT_MAX: '1000',
    });
    app = createApp({ config, logger: silent, prisma: db });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('registers, logs in and reads /me from the database', async () => {
    const reg = await request(app).post('/api/auth/register').send({ email: email('a'), password: PASSWORD, displayName: 'Ann' });
    expect(reg.status).toBe(202);
    const row = await db.user.findUnique({ where: { email: email('a') } });
    expect(row.role).toBe('USER');
    expect(row.passwordHash).toMatch(/^\$2[aby]\$/);

    const login = await request(app).post('/api/auth/login').send({ email: email('a'), password: PASSWORD });
    expect(login.status).toBe(200);
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe(email('a'));
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    await request(app).post('/api/auth/register').send({ email: email('b'), password: PASSWORD, displayName: 'Bob' });
    const login = await request(app).post('/api/auth/login').send({ email: email('b'), password: PASSWORD });
    const original = cookieFrom(login);

    const rotated = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    expect(rotated.status).toBe(200);
    const fresh = cookieFrom(rotated);

    // Age the rotation past the 10-second grace window so the replay counts as theft.
    await db.refreshToken.updateMany({ where: { revokedAt: { not: null } }, data: { revokedAt: new Date(Date.now() - 60_000) } });

    const replay = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    expect(replay.status).toBe(401);

    const afterReplay = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', fresh);
    expect(afterReplay.status).toBe(401);

    const audit = await db.auditLog.findFirst({ where: { action: 'AUTH_REFRESH_REUSE' }, orderBy: { createdAt: 'desc' } });
    expect(audit).not.toBeNull();
  });

  it('rejects a suspended account at login and on existing access tokens', async () => {
    await request(app).post('/api/auth/register').send({ email: email('c'), password: PASSWORD, displayName: 'Cy' });
    const login = await request(app).post('/api/auth/login').send({ email: email('c'), password: PASSWORD });
    await db.user.update({ where: { email: email('c') }, data: { status: 'SUSPENDED' } });

    const denied = await request(app).post('/api/auth/login').send({ email: email('c'), password: PASSWORD });
    expect(denied.status).toBe(403);

    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(me.status).toBe(401);
  });

  it('applies a role change from the database to the next request', async () => {
    await request(app).post('/api/auth/register').send({ email: email('d'), password: PASSWORD, displayName: 'Dee' });
    const login = await request(app).post('/api/auth/login').send({ email: email('d'), password: PASSWORD });
    await db.user.update({ where: { email: email('d') }, data: { role: 'ADMIN' } });
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(me.body.user.role).toBe('ADMIN');
  });

  it('revokes the session on logout in the database', async () => {
    await request(app).post('/api/auth/register').send({ email: email('e'), password: PASSWORD, displayName: 'Eve' });
    const login = await request(app).post('/api/auth/login').send({ email: email('e'), password: PASSWORD });
    await request(app).post('/api/auth/logout').set(CLIENT).set('Cookie', cookieFrom(login));
    const again = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookieFrom(login));
    expect(again.status).toBe(401);
  });

  it('lets exactly one of ten concurrent refreshes create a successor in PostgreSQL', async () => {
    await request(app).post('/api/auth/register').send({ email: email('f'), password: PASSWORD, displayName: 'Eff' });
    const login = await request(app).post('/api/auth/login').send({ email: email('f'), password: PASSWORD });
    const original = cookieFrom(login);
    // Diagnostic logger: records the server-side error behind any 500 (safe fields only).
    const diagnostics = [];
    const diagApp = createApp({
      config: loadEnv({
        NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET,
        BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000',
      }),
      logger: pino({ level: 'error' }, { write: (line) => diagnostics.push(line.trim()) }),
      prisma: db,
    });
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => request(diagApp).post('/api/auth/refresh').set(CLIENT).set('Cookie', original)),
    );
    if (diagnostics.length) console.error('SERVER ERRORS DURING CONCURRENT REFRESH:\n' + diagnostics.join('\n'));
    const outcomes = responses.map((r) => `${r.status}:${r.body?.error?.code ?? 'ok'}`);
    const summary = outcomes.reduce((acc, o) => ({ ...acc, [o]: (acc[o] ?? 0) + 1 }), {});
    expect(summary, `outcomes: ${JSON.stringify(summary)}; first non-rotating body: ${JSON.stringify(responses.find((r) => r.status !== 200 && r.body?.error?.code !== 'SESSION_ROTATING')?.body ?? null)}`)
      .toEqual({ '200:ok': 1, '401:SESSION_ROTATING': 9 });

    const user = await db.user.findUnique({ where: { email: email('f') } });
    const family = await db.refreshToken.findMany({ where: { userId: user.id } });
    // Exactly one successor: the original token and the single winner's token. No extra live tokens.
    expect(family.filter((t) => t.revokedAt === null)).toHaveLength(1);
  });

  it('keeps the session through a grace-window replay, then revokes it after the window', async () => {
    await request(app).post('/api/auth/register').send({ email: email('g'), password: PASSWORD, displayName: 'Gee' });
    const login = await request(app).post('/api/auth/login').send({ email: email('g'), password: PASSWORD });
    const original = cookieFrom(login);
    const rotated = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);

    const inWindow = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    expect(inWindow.body.error.code).toBe('SESSION_ROTATING');
    const stillLive = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookieFrom(rotated));
    expect(stillLive.status).toBe(200);

    await db.refreshToken.updateMany({ where: { revokedAt: { not: null } }, data: { revokedAt: new Date(Date.now() - 60_000) } });
    const afterWindow = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    expect(afterWindow.body.error.code).toBe('SESSION_REVOKED');
    const user = await db.user.findUnique({ where: { email: email('g') } });
    const live = await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } });
    expect(live).toBe(0);
  });
});

// Failure injection in PostgreSQL. Triggers raise errors only while a switch row is on, so the real
// database rolls back the rotation or registration. Runs only against the disposable test branch.
describeDb('atomicity under database failure (triggers as fault injection)', () => {
  let db;
  let app;
  const tag = `x${Date.now()}`;
  const email = (name) => `${name}-${tag}@test.local`;
  const setFault = (name, on) => db.$executeRawUnsafe(`UPDATE "KbTestFault" SET "on" = ${on} WHERE name = '${name}'`);

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    app = createApp({
      config: loadEnv({
        NODE_ENV: 'test',
        JWT_SECRET: process.env.TEST_JWT_SECRET,
        REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET,
        BCRYPT_ROUNDS: '10',
        AUTH_RATE_LIMIT_MAX: '1000',
      }),
      logger: silent,
      prisma: db,
    });
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "KbTestFault" (name TEXT PRIMARY KEY, "on" BOOLEAN NOT NULL DEFAULT FALSE)`);
    await db.$executeRawUnsafe(`INSERT INTO "KbTestFault" (name, "on") VALUES ('refresh_insert', FALSE), ('refresh_link', FALSE), ('audit_insert', FALSE) ON CONFLICT (name) DO NOTHING`);
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION kb_test_fault_refresh_insert() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF EXISTS (SELECT 1 FROM "KbTestFault" WHERE name = 'refresh_insert' AND "on") THEN
          RAISE EXCEPTION 'injected fault: refresh_insert';
        END IF;
        RETURN NEW;
      END $f$`);
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION kb_test_fault_refresh_link() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW."replacedById" IS NOT NULL AND EXISTS (SELECT 1 FROM "KbTestFault" WHERE name = 'refresh_link' AND "on") THEN
          RAISE EXCEPTION 'injected fault: refresh_link';
        END IF;
        RETURN NEW;
      END $f$`);
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION kb_test_fault_audit() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF EXISTS (SELECT 1 FROM "KbTestFault" WHERE name = 'audit_insert' AND "on") THEN
          RAISE EXCEPTION 'injected fault: audit_insert';
        END IF;
        RETURN NEW;
      END $f$`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_test_fault_refresh_insert ON "RefreshToken"`);
    await db.$executeRawUnsafe(`CREATE TRIGGER kb_test_fault_refresh_insert BEFORE INSERT ON "RefreshToken" FOR EACH ROW EXECUTE FUNCTION kb_test_fault_refresh_insert()`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_test_fault_refresh_link ON "RefreshToken"`);
    await db.$executeRawUnsafe(`CREATE TRIGGER kb_test_fault_refresh_link BEFORE UPDATE ON "RefreshToken" FOR EACH ROW EXECUTE FUNCTION kb_test_fault_refresh_link()`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_test_fault_audit ON "AuditLog"`);
    await db.$executeRawUnsafe(`CREATE TRIGGER kb_test_fault_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION kb_test_fault_audit()`);
  });

  afterEach(async () => {
    await setFault('refresh_insert', false);
    await setFault('refresh_link', false);
    await setFault('audit_insert', false);
  });

  afterAll(async () => {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_test_fault_refresh_insert ON "RefreshToken"`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_test_fault_refresh_link ON "RefreshToken"`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_test_fault_audit ON "AuditLog"`);
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "KbTestFault"`);
    await closeTestDb();
  });

  async function session(name) {
    const reg = await request(app).post('/api/auth/register').send({ email: email(name), password: PASSWORD, displayName: 'Fault Test' });
    expect(reg.status, JSON.stringify(reg.body)).toBe(202);
    const login = await request(app).post('/api/auth/login').send({ email: email(name), password: PASSWORD });
    expect(login.status, JSON.stringify(login.body)).toBe(200);
    return cookieFrom(login);
  }

  it('successor insert failure: the old token is not revoked and the session still works', async () => {
    const cookie = await session('ins');
    const user = await db.user.findUnique({ where: { email: email('ins') } });
    const before = await db.refreshToken.count({ where: { userId: user.id } });
    await setFault('refresh_insert', true);
    const failed = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookie);
    expect(failed.status).toBe(500);
    expect(await db.refreshToken.count({ where: { userId: user.id } })).toBe(before);
    expect(await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
    await setFault('refresh_insert', false);
    const retry = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookie);
    expect(retry.status).toBe(200);
  });

  it('successor link failure: the claim rolls back, the old token stays live, no successor is stranded', async () => {
    const cookie = await session('lnk');
    const user = await db.user.findUnique({ where: { email: email('lnk') } });
    const before = await db.refreshToken.count({ where: { userId: user.id } });
    await setFault('refresh_link', true);
    const failed = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookie);
    expect(failed.status).toBe(500);
    expect(await db.refreshToken.count({ where: { userId: user.id } })).toBe(before);
    expect(await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
    await setFault('refresh_link', false);
    expect((await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookie)).status).toBe(200);
  });

  it('registration audit failure rolls back the account (no user row is created)', async () => {
    await setFault('audit_insert', true);
    const res = await request(app).post('/api/auth/register').send({ email: email('rb'), password: PASSWORD, displayName: 'Rb' });
    expect(res.status).toBe(500);
    await setFault('audit_insert', false);
    expect(await db.user.findUnique({ where: { email: email('rb') } })).toBeNull();
  });

  it('concurrent refreshes in PostgreSQL create exactly one successor (no 500s)', async () => {
    const cookie = await session('conc');
    const user = await db.user.findUnique({ where: { email: email('conc') } });
    const before = await db.refreshToken.count({ where: { userId: user.id } });
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookie)),
    );
    const outcomes = responses.map((r) => `${r.status}:${r.body?.error?.code ?? 'ok'}`);
    const summary = outcomes.reduce((acc, o) => ({ ...acc, [o]: (acc[o] ?? 0) + 1 }), {});
    expect(summary, `outcomes: ${JSON.stringify(summary)}; first non-rotating body: ${JSON.stringify(responses.find((r) => r.status !== 200 && r.body?.error?.code !== 'SESSION_ROTATING')?.body ?? null)}`)
      .toEqual({ '200:ok': 1, '401:SESSION_ROTATING': 24 });
    expect(responses.some((r) => r.status >= 500)).toBe(false);
    expect(await db.refreshToken.count({ where: { userId: user.id } }) - before).toBe(1);
    expect(await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } })).toBe(1);
  });
});

// Concurrency verification at 5, 10 and 25 simultaneous refreshes. Outcomes are counted separately:
// success, SESSION_ROTATING (correct retryable response), DATABASE_UNAVAILABLE (connection failure
// after bounded retries) and application errors. Timings and retry warnings are written to stderr.
describeDb('concurrent refresh verification (5, 10, 25 simultaneous requests)', () => {
  let db;
  let app;
  let retryWarnings = [];
  const tag = `k${Date.now()}`;

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    app = createApp({
      config: loadEnv({
        NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET,
        BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000',
      }),
      logger: pino({ level: 'warn' }, { write: (line) => {
        const entry = JSON.parse(line);
        if (entry.msg === 'database connection attempt failed') retryWarnings.push(entry);
      } }),
      prisma: db,
    });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const outcome = (r) => {
    if (r.status === 200) return 'success';
    if (r.body?.error?.code === 'SESSION_ROTATING') return 'rotating';
    if (r.body?.error?.code === 'DATABASE_UNAVAILABLE') return 'connection_failure';
    return `application:${r.status}:${r.body?.error?.code ?? 'none'}`;
  };

  for (const width of [5, 10, 25]) {
    it(`${width} simultaneous refreshes: one successor, correct responses, no revocation`, async () => {
      const name = `w${width}-${tag}@test.local`;
      await request(app).post('/api/auth/register').send({ email: name, password: PASSWORD, displayName: 'Width Test' }).expect(202);
      const login = await request(app).post('/api/auth/login').send({ email: name, password: PASSWORD }).expect(200);
      const cookie = cookieFrom(login);
      const user = await db.user.findUnique({ where: { email: name } });
      const before = await db.refreshToken.count({ where: { userId: user.id } });

      retryWarnings = [];
      const started = Date.now();
      const responses = await Promise.all(
        Array.from({ length: width }, () => request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookie)),
      );
      const elapsedMs = Date.now() - started;

      const counts = responses.map(outcome).reduce((acc, o) => ({ ...acc, [o]: (acc[o] ?? 0) + 1 }), {});
      const successorsCreated = (await db.refreshToken.count({ where: { userId: user.id } })) - before;
      const live = await db.refreshToken.count({ where: { userId: user.id, revokedAt: null } });
      const reuseAudits = await db.auditLog.count({ where: { action: 'AUTH_REFRESH_REUSE', actorId: user.id } });
      const retryCodes = retryWarnings.map((w) => `${w.code}#${w.attempt}${w.exhausted ? '!' : ''}`);
      process.stderr.write(`\nCONCURRENCY width=${width} elapsedMs=${elapsedMs} outcomes=${JSON.stringify(counts)} successorsCreated=${successorsCreated} liveTokens=${live} reuseAudits=${reuseAudits} retries=${JSON.stringify(retryCodes)}\n`);

      expect(counts.success ?? 0, `outcomes ${JSON.stringify(counts)}`).toBe(1);
      expect(Object.keys(counts).filter((k) => k.startsWith('application')), JSON.stringify(counts)).toEqual([]);
      expect(successorsCreated).toBe(1);
      expect(live).toBe(1);
      expect(reuseAudits).toBe(0);
    }, 120_000);
  }
});
