import { describe, it, expect } from 'vitest';
import request from 'supertest';
import pino from 'pino';
import { createLogger } from '../src/config/logger.js';
import jwt from 'jsonwebtoken';
import { safeError } from '../src/config/logger.js';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { buildAuth } from '../src/security/buildAuth.js';
import { createFakePrisma } from './helpers/fakePrisma.js';
import { bootstrapSuperAdmin, describeBootstrapError, BootstrapInputError } from '../src/services/bootstrap.service.js';
import { canManageAccount, canAccessOwned } from '../src/security/policies.js';
import { createPasswordService } from '../src/security/password.js';
import { createTokenService } from '../src/security/tokens.js';
import { createAuditService } from '../src/services/audit.service.js';
import { createAuthService, REFRESH_GRACE_MS } from '../src/services/auth.service.js';

const silent = pino({ level: 'silent' });
const PASSWORD = 'correct-horse-battery';
const CLIENT = { 'X-Krikbuzz-Client': 'web' };
const here = path.dirname(fileURLToPath(import.meta.url));

function buildConfig(overrides = {}) {
  return loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET: 'j'.repeat(40),
    REFRESH_TOKEN_SECRET: 'r'.repeat(40),
    BCRYPT_ROUNDS: '10',
    AUTH_RATE_LIMIT_MAX: '1000',
    FRONTEND_URL: 'http://localhost:5173',
    ...overrides,
  });
}

function cookieFrom(res) {
  const entry = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('kb_refresh='));
  return entry ? entry.split(';')[0] : null;
}

function ageRotations(prisma) {
  prisma.refreshToken.rows.forEach((r) => { if (r.revokedAt) r.revokedAt = new Date(Date.now() - 60_000); });
}

describe('concurrent refresh-token rotation', () => {
  it('lets exactly one of ten simultaneous refreshes rotate the token', async () => {
    const prisma = createFakePrisma();
    const config = buildConfig();
    const auth = buildAuth({ config, prisma, logger: silent });
    await auth.service.register({ email: 'race@example.com', password: PASSWORD, displayName: 'Race', requestId: 'r1' });
    const { refreshToken } = await auth.service.login({ email: 'race@example.com', password: PASSWORD, requestId: 'r2' });

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => auth.service.refresh({ refreshToken, requestId: 'r3' })),
    );
    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r) => r.status === 'rejected');

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);
    expect(losers.every((r) => r.reason.code === 'SESSION_ROTATING')).toBe(true);
  });

  it('keeps the session alive for the winner after a lost race', async () => {
    const prisma = createFakePrisma();
    const auth = buildAuth({ config: buildConfig(), prisma, logger: silent });
    await auth.service.register({ email: 'race2@example.com', password: PASSWORD, displayName: 'Race', requestId: 'r1' });
    const { refreshToken } = await auth.service.login({ email: 'race2@example.com', password: PASSWORD, requestId: 'r2' });
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => auth.service.refresh({ refreshToken, requestId: 'r3' })),
    );
    const winner = results.find((r) => r.status === 'fulfilled').value;
    const next = await auth.service.refresh({ refreshToken: winner.refreshToken, requestId: 'r4' });
    expect(next.accessToken).toBeTruthy();
  });
});

describe('refresh-token replay revokes the entire session family', () => {
  it('revokes every token in the family and the access tokens issued for it', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'replay@example.com', password: PASSWORD, displayName: 'Rep' });
    const login = await request(app).post('/api/auth/login').send({ email: 'replay@example.com', password: PASSWORD });
    const stolen = cookieFrom(login);
    const rotated = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', stolen);
    const legitimateAccess = rotated.body.accessToken;
    const legitimateCookie = cookieFrom(rotated);
    ageRotations(prisma);

    const replay = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', stolen);
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('SESSION_REVOKED');

    const family = prisma.refreshToken.rows.filter((r) => r.familyId === prisma.refreshToken.rows[0].familyId);
    expect(family.length).toBeGreaterThanOrEqual(2);
    expect(family.every((r) => r.revokedAt)).toBe(true);

    const legitRefresh = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', legitimateCookie);
    expect(legitRefresh.status).toBe(401);
    const protectedCall = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${legitimateAccess}`);
    expect(protectedCall.status).toBe(401);
  });

  it('treats a replay inside the grace window as a double-submit and keeps the session', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'grace@example.com', password: PASSWORD, displayName: 'Gra' });
    const login = await request(app).post('/api/auth/login').send({ email: 'grace@example.com', password: PASSWORD });
    const original = cookieFrom(login);
    const rotated = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    const again = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('SESSION_ROTATING');
    const still = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookieFrom(rotated));
    expect(still.status).toBe(200);
  });
});

describe('rate limiting', () => {
  it('limits login attempts per window', async () => {
    const app = createApp({ config: buildConfig({ AUTH_RATE_LIMIT_MAX: '2' }), logger: silent, prisma: createFakePrisma() });
    const attempt = () => request(app).post('/api/auth/login').send({ email: 'x@y.co', password: 'wrong-password-1' });
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(401);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });

  it('limits registration attempts on the same budget', async () => {
    const app = createApp({ config: buildConfig({ AUTH_RATE_LIMIT_MAX: '1' }), logger: silent, prisma: createFakePrisma() });
    await request(app).post('/api/auth/register').send({ email: 'a1@b.co', password: PASSWORD, displayName: 'Ann' });
    const second = await request(app).post('/api/auth/register').send({ email: 'a2@b.co', password: PASSWORD, displayName: 'Ann' });
    expect(second.status).toBe(429);
  });

  it('limits refresh attempts', async () => {
    const app = createApp({ config: buildConfig({ AUTH_RATE_LIMIT_MAX: '2' }), logger: silent, prisma: createFakePrisma() });
    const attempt = () => request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', 'kb_refresh=bogus');
    await attempt();
    await attempt();
    expect((await attempt()).status).toBe(429);
  });
});

describe('CSRF protection and CORS', () => {
  const app = () => createApp({ config: buildConfig(), logger: silent, prisma: createFakePrisma() });

  it('rejects refresh without the client header', async () => {
    const res = await request(app()).post('/api/auth/refresh').set('Cookie', 'kb_refresh=x');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CLIENT_HEADER_REQUIRED');
  });

  it('rejects logout without the client header', async () => {
    const res = await request(app()).post('/api/auth/logout').set('Cookie', 'kb_refresh=x');
    expect(res.status).toBe(403);
  });

  it('rejects a wrong client header value', async () => {
    const res = await request(app()).post('/api/auth/logout').set('X-Krikbuzz-Client', 'evil').set('Cookie', 'kb_refresh=x');
    expect(res.status).toBe(403);
  });

  it('does not allow cross-origin reads from an unlisted origin', async () => {
    const res = await request(app()).get('/api/health/live').set('Origin', 'https://evil.example');
    expect(res.headers['access-control-allow-origin']).not.toBe('https://evil.example');
  });

  it('allows the configured frontend origin with credentials', async () => {
    const res = await request(app()).get('/api/health/live').set('Origin', 'http://localhost:5173');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });
});

describe('audit records', () => {
  it('records registration, login, logout and refresh-token reuse', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'aud@example.com', password: PASSWORD, displayName: 'Aud' });
    const login = await request(app).post('/api/auth/login').send({ email: 'aud@example.com', password: PASSWORD });
    const original = cookieFrom(login);
    await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    ageRotations(prisma);
    await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    await request(app).post('/api/auth/logout').set(CLIENT).set('Cookie', cookieFrom(login) ?? original);

    const actions = prisma.auditLog.rows.map((r) => `${r.action}:${r.result}`);
    expect(actions).toContain('AUTH_REGISTER:SUCCESS');
    expect(actions).toContain('AUTH_LOGIN:SUCCESS');
    expect(actions).toContain('AUTH_REFRESH_REUSE:DENIED');
    expect(actions.some((a) => a.startsWith('AUTH_LOGOUT:'))).toBe(true);
  });

  it('never stores passwords or tokens in audit records', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'sec@example.com', password: PASSWORD, displayName: 'Sec' });
    await request(app).post('/api/auth/login').send({ email: 'sec@example.com', password: 'wrong-password-1' });
    const dump = JSON.stringify(prisma.auditLog.rows);
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toContain('wrong-password-1');
    expect(dump).not.toMatch(/eyJ[A-Za-z0-9_-]+\./); // JWT prefix
  });

  it('records the administrative bootstrap, and records nothing when refused', async () => {
    const prisma = createFakePrisma();
    const created = await bootstrapSuperAdmin({ prisma, email: 'root@example.com', password: PASSWORD });
    expect(created.status).toBe('created');
    expect(prisma.auditLog.rows.map((r) => r.action)).toEqual(['BOOTSTRAP_SUPER_ADMIN']);
    const refused = await bootstrapSuperAdmin({ prisma, email: 'root2@example.com', password: PASSWORD });
    expect(refused.status).toBe('exists');
    expect(prisma.auditLog.rows).toHaveLength(1);
  });
});

describe('bootstrap of the Super Admin', () => {
  it('refuses when a Super Admin already exists and creates no second account', async () => {
    const prisma = createFakePrisma();
    await bootstrapSuperAdmin({ prisma, email: 'first@example.com', password: PASSWORD });
    const second = await bootstrapSuperAdmin({ prisma, email: 'second@example.com', password: PASSWORD });
    expect(second.status).toBe('exists');
    expect(prisma.user.rows.filter((u) => u.role === 'SUPER_ADMIN')).toHaveLength(1);
    expect(prisma.user.rows.some((u) => u.email === 'second@example.com')).toBe(false);
  });

  it('rejects an invalid email or a short password before touching the database', async () => {
    const prisma = createFakePrisma();
    await expect(bootstrapSuperAdmin({ prisma, email: 'not-an-email', password: PASSWORD })).rejects.toBeInstanceOf(BootstrapInputError);
    await expect(bootstrapSuperAdmin({ prisma, email: 'a@b.co', password: 'short' })).rejects.toBeInstanceOf(BootstrapInputError);
    expect(prisma.user.rows).toHaveLength(0);
  });

  it('reports a database failure without exposing the connection string', async () => {
    const leaky = 'postgresql://neondb_owner:TOPSECRET@ep-x.neon.tech/neondb';
    const prisma = {
      user: {
        count: async () => {
          throw Object.assign(new Error(`Can't reach database server at ${leaky}`), { name: 'PrismaClientInitializationError', code: 'P1001' });
        },
      },
    };
    const err = await bootstrapSuperAdmin({ prisma, email: 'a@b.co', password: PASSWORD }).catch((e) => e);
    const message = describeBootstrapError(err);
    expect(message).toMatch(/P1001/);
    expect(message).not.toContain('TOPSECRET');
    expect(message).not.toContain('neon.tech');
  });

  it('exits non-zero with a safe message when the database is unreachable', () => {
    const script = path.resolve(here, '../scripts/bootstrap-super-admin.js');
    const result = spawnSync(process.execPath, [script], {
      encoding: 'utf8',
      timeout: 90_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        DATABASE_URL: 'postgresql://unreachable_user:unreachable_pass@127.0.0.1:1/nodb',
        SUPER_ADMIN_EMAIL: 'root@example.com',
        SUPER_ADMIN_PASSWORD: PASSWORD,
        HOME: process.env.HOME,
      },
    });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(1);
    expect(output).toMatch(/Database error \(PrismaClientInitializationError\)/);
    expect(output).not.toContain('unreachable_pass');
    expect(output).not.toContain('127.0.0.1:1');
  }, 120_000);
});

describe('revoked sessions cannot reach protected endpoints', () => {
  it('rejects the access token after logout', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'rev@example.com', password: PASSWORD, displayName: 'Rev' });
    const login = await request(app).post('/api/auth/login').send({ email: 'rev@example.com', password: PASSWORD });
    await request(app).post('/api/auth/logout').set(CLIENT).set('Cookie', cookieFrom(login));
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(res.status).toBe(401);
  });

  it('rejects the access token of a suspended user on every request', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'sus@example.com', password: PASSWORD, displayName: 'Sus' });
    const login = await request(app).post('/api/auth/login').send({ email: 'sus@example.com', password: PASSWORD });
    prisma.user.rows[0].status = 'SUSPENDED';
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
    expect(res.status).toBe(401);
  });
});

describe('resource-ownership foundation', () => {
  const admin = { id: 'a1', role: 'ADMIN' };
  const superAdmin = { id: 's1', role: 'SUPER_ADMIN' };
  const operator = { id: 'o1', role: 'SCORING_OPERATOR' };
  const user = { id: 'u1', role: 'USER' };
  const otherUser = { id: 'u2', role: 'USER' };

  it.each([
    ['admin cannot manage a user (no Admin account authority in spec)', admin, { id: 'x', role: 'USER' }, false],
    ['admin cannot manage another admin', admin, { id: 'x', role: 'ADMIN' }, false],
    ['admin cannot manage a super admin', admin, { id: 'x', role: 'SUPER_ADMIN' }, false],
    ['super admin manages an admin', superAdmin, { id: 'x', role: 'ADMIN' }, true],
    ['super admin manages a user (suspension)', superAdmin, { id: 'x', role: 'USER' }, true],
    ['super admin cannot manage a peer super admin', superAdmin, { id: 'x', role: 'SUPER_ADMIN' }, false],
    ['super admin cannot suspend itself', superAdmin, { id: 's1', role: 'SUPER_ADMIN' }, false],
    ['operator manages nothing', operator, { id: 'x', role: 'USER' }, false],
    ['user manages nothing', user, { id: 'x', role: 'USER' }, false],
    ['missing actor is denied', null, { id: 'x', role: 'USER' }, false],
    ['missing target is denied', superAdmin, null, false],
  ])('account policy: %s', (_name, actor, target, expected) => {
    expect(canManageAccount(actor, target)).toBe(expected);
  });

  it('lets a user access only their own private data', () => {
    expect(canAccessOwned(user, 'u1')).toBe(true);
    expect(canAccessOwned(otherUser, 'u1')).toBe(false);
    expect(canAccessOwned(admin, 'u1')).toBe(false);
  });

  it('lets a super admin read (not write) private data only when explicitly allowed', () => {
    expect(canAccessOwned(superAdmin, 'u1')).toBe(false);
    expect(canAccessOwned(superAdmin, 'u1', { allowSuperAdminRead: true })).toBe(true);
    expect(canAccessOwned(superAdmin, 'u1', { allowSuperAdminRead: true, write: true })).toBe(false);
  });

  it('denies when the owner id or actor id is missing', () => {
    expect(canAccessOwned(user, undefined)).toBe(false);
    expect(canAccessOwned({ role: 'USER' }, 'u1')).toBe(false);
  });
});

describe('grace window review (server clock, boundaries, chains)', () => {
  function serviceWithClock() {
    const prisma = createFakePrisma();
    const clock = { t: Date.parse('2026-12-25T10:00:00Z') };
    const tokens = createTokenService({
      jwtSecret: 'j'.repeat(40), refreshSecret: 'r'.repeat(40), accessTtl: '15m', refreshTtl: '7d',
    });
    const auth = createAuthService({
      prisma,
      passwords: createPasswordService({ rounds: 10 }),
      tokens,
      audit: createAuditService(prisma),
      now: () => new Date(clock.t),
    });
    return { prisma, clock, auth };
  }

  async function sessionWithOneRotation() {
    const env = serviceWithClock();
    await env.auth.register({ email: 'g@example.com', password: PASSWORD, displayName: 'Gee', requestId: 'r' });
    const login = await env.auth.login({ email: 'g@example.com', password: PASSWORD, requestId: 'r' });
    const t0 = login.refreshToken;
    const rotated = await env.auth.refresh({ refreshToken: t0, requestId: 'r' });
    return { ...env, t0, t1: rotated.refreshToken };
  }

  it('grants grace at exactly 10 seconds and revokes the family at 10.001 seconds', async () => {
    const { auth, clock, t0 } = await sessionWithOneRotation();
    clock.t += REFRESH_GRACE_MS;
    await expect(auth.refresh({ refreshToken: t0, requestId: 'x' })).rejects.toMatchObject({ code: 'SESSION_ROTATING' });
    clock.t += 1;
    await expect(auth.refresh({ refreshToken: t0, requestId: 'x' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });

  it('applies grace only to the immediate predecessor: an older link in a chain is replay', async () => {
    const { auth, clock, t0, t1 } = await sessionWithOneRotation();
    clock.t += 1000;
    const t2 = (await auth.refresh({ refreshToken: t1, requestId: 'x' })).refreshToken;
    clock.t += 2000;
    // t0 was rotated 3 seconds ago, but its successor t1 is itself already rotated: this is replay.
    await expect(auth.refresh({ refreshToken: t0, requestId: 'x' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    // Family revoked just now. Presenting t2 after the link window is a plain revoked session.
    clock.t += 11_000;
    await expect(auth.refresh({ refreshToken: t2, requestId: 'x' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });

  it('does not grant grace after logout revokes the family', async () => {
    const { auth, clock, t0, t1 } = await sessionWithOneRotation();
    await auth.logout({ refreshToken: t1, requestId: 'x' });
    clock.t += 1000;
    await expect(auth.refresh({ refreshToken: t0, requestId: 'x' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });

  it('returns no successor token during a grace response (no capability gained)', async () => {
    const { auth, prisma, t0 } = await sessionWithOneRotation();
    const before = prisma.refreshToken.rows.length;
    await expect(auth.refresh({ refreshToken: t0, requestId: 'x' })).rejects.toMatchObject({ code: 'SESSION_ROTATING' });
    expect(prisma.refreshToken.rows.length).toBe(before);
  });

  it('resolveAccess rejects a missing session identifier instead of matching broadly', async () => {
    const { auth, prisma } = await sessionWithOneRotation();
    const user = prisma.user.rows[0];
    expect(await auth.resolveAccess({ userId: user.id, sessionId: undefined })).toBeNull();
    expect(await auth.resolveAccess({ userId: undefined, sessionId: user.id })).toBeNull();
  });

  it('keeps the cookie during a grace response (controller does not clear it)', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'ck@example.com', password: PASSWORD, displayName: 'Ck' });
    const login = await request(app).post('/api/auth/login').send({ email: 'ck@example.com', password: PASSWORD });
    const original = cookieFrom(login);
    await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    const res = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', original);
    expect(res.body.error.code).toBe('SESSION_ROTATING');
    expect((res.headers['set-cookie'] ?? []).join(';')).not.toMatch(/kb_refresh=;/);
  });
});

describe('Phase 3 review regressions', () => {
  const JWT = 'j'.repeat(40);

  it('refresh does not depend on interactive transactions (rotation is one atomic call)', async () => {
    const prisma = createFakePrisma();
    const auth = buildAuth({ config: buildConfig(), prisma, logger: silent });
    await auth.service.register({ email: 'tx@example.com', password: PASSWORD, displayName: 'Tx', requestId: 'r' });
    const { refreshToken } = await auth.service.login({ email: 'tx@example.com', password: PASSWORD, requestId: 'r' });
    prisma.$transaction = async () => {
      throw Object.assign(new Error('Unable to start a transaction in the given time.'), { code: 'P2028' });
    };
    const next = await auth.service.refresh({ refreshToken, requestId: 'r' });
    expect(next.accessToken).toBeTruthy();
  });

  it('25 simultaneous refreshes: one success, every other request is SESSION_ROTATING, none fail otherwise', async () => {
    const prisma = createFakePrisma();
    const auth = buildAuth({ config: buildConfig(), prisma, logger: silent });
    await auth.service.register({ email: 'many@example.com', password: PASSWORD, displayName: 'Many', requestId: 'r' });
    const { refreshToken } = await auth.service.login({ email: 'many@example.com', password: PASSWORD, requestId: 'r' });
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => auth.service.refresh({ refreshToken, requestId: 'r' })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    expect(rejected).toHaveLength(24);
    expect(rejected.every((e) => e.code === 'SESSION_ROTATING')).toBe(true);
    expect(prisma.refreshToken.rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
  });

  it('a revoked token with no successor link is a revoked session (rotation is atomic, so no gap exists)', async () => {
    const prisma = createFakePrisma();
    const auth = buildAuth({ config: buildConfig(), prisma, logger: silent });
    await auth.service.register({ email: 'gap@example.com', password: PASSWORD, displayName: 'Gap', requestId: 'r' });
    const { refreshToken } = await auth.service.login({ email: 'gap@example.com', password: PASSWORD, requestId: 'r' });
    prisma.refreshToken.rows[0].revokedAt = new Date();
    await expect(auth.service.refresh({ refreshToken, requestId: 'r' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });

  it('spoofed X-Forwarded-For cannot bypass the limit when TRUST_PROXY_HOPS is 0', async () => {
    const app = createApp({ config: buildConfig({ AUTH_RATE_LIMIT_MAX: '2', TRUST_PROXY_HOPS: '0' }), logger: silent, prisma: createFakePrisma() });
    const attempt = (ip) => request(app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ email: 'a@b.co', password: 'wrong-password-1' });
    await attempt('10.0.0.1');
    await attempt('10.0.0.2');
    expect((await attempt('10.0.0.3')).status).toBe(429);
  });

  it('with TRUST_PROXY_HOPS=1 the rate-limit key comes from the proxy-appended client address', async () => {
    const app = createApp({ config: buildConfig({ AUTH_RATE_LIMIT_MAX: '2', TRUST_PROXY_HOPS: '1' }), logger: silent, prisma: createFakePrisma() });
    const attempt = (ip) => request(app).post('/api/auth/login').set('X-Forwarded-For', ip).send({ email: 'a@b.co', password: 'wrong-password-1' });
    expect((await attempt('10.0.0.1')).status).toBe(401);
    expect((await attempt('10.0.0.2')).status).toBe(401);
    expect((await attempt('10.0.0.3')).status).toBe(401);
  });

  it('production startup requires TRUST_PROXY_HOPS', () => {
    const base = {
      NODE_ENV: 'production', DATABASE_URL: 'postgresql://x', REDIS_URL: 'rediss://x',
      JWT_SECRET: JWT, REFRESH_TOKEN_SECRET: 'r'.repeat(40), PROXY_SECRET: 'p'.repeat(40), FRONTEND_URL: 'https://krikbuzz.example/',
    };
    expect(() => loadEnv(base)).toThrow(/TRUST_PROXY_HOPS/);
    expect(loadEnv({ ...base, TRUST_PROXY_HOPS: '1' }).TRUST_PROXY_HOPS).toBe(1);
  });

  it('production startup requires the proxy secret and an https website address', () => {
    const base = {
      NODE_ENV: 'production', DATABASE_URL: 'postgresql://x', REDIS_URL: 'rediss://x', TRUST_PROXY_HOPS: '3',
      JWT_SECRET: JWT, REFRESH_TOKEN_SECRET: 'r'.repeat(40), PROXY_SECRET: 'p'.repeat(40), FRONTEND_URL: 'https://krikbuzz.example/',
    };
    expect(loadEnv(base).FRONTEND_URL).toBe('https://krikbuzz.example');
    expect(() => loadEnv({ ...base, PROXY_SECRET: '' })).toThrow(/PROXY_SECRET/);
    expect(() => loadEnv({ ...base, FRONTEND_URL: '' })).toThrow(/FRONTEND_URL/);
  });

  describe('behind the website', () => {
    const SECRET = 'proxy-secret-'.repeat(4);
    const build = (env = {}) => createApp({ config: buildConfig({ PROXY_SECRET: SECRET, TRUST_PROXY_HOPS: '3', AUTH_RATE_LIMIT_MAX: '2', ...env }), logger: silent, prisma: createFakePrisma() });
    const login = (app, chain, secret = SECRET) => request(app).post('/api/auth/login').set('X-Krikbuzz-Proxy', secret).set('X-Forwarded-For', chain).send({ email: 'a@b.co', password: 'wrong-password-1' });

    it('refuses requests that did not come through it, except the liveness check', async () => {
      const app = build();
      for (const path of ['/api/public/matches', '/api/health', '/api/auth/me', '/api/nope', '/API/public/matches', '/api//health/live']) {
        const res = await request(app).get(path);
        expect(res.status, path).toBe(403);
        expect(res.body.error.code).toBe('USE_THE_WEBSITE');
      }
      expect((await login(app, '1.1.1.1', 'wrong')).status).toBe(403);
      expect((await login(app, '1.1.1.1', `${SECRET}x`)).status).toBe(403);
      expect((await request(app).get('/api/health/live')).status).toBe(200);
      expect((await login(app, '1.1.1.1')).status).toBe(401);
    });

    it('counts each visitor separately, by the address the website reports', async () => {
      const app = build();
      const chain = (visitor) => `${visitor}, 76.76.21.9, 172.70.1.1`;
      expect((await login(app, chain('1.1.1.1'))).status).toBe(401);
      expect((await login(app, chain('1.1.1.1'))).status).toBe(401);
      expect((await login(app, chain('1.1.1.1'))).status).toBe(429);
      expect((await login(app, chain('2.2.2.2'))).status).toBe(401);
    });

    it('no answer may be stored, and the secret is never logged', async () => {
      const written = [];
      const log = createLogger();
      log[pino.symbols.streamSym] = { write: (line) => written.push(line) };
      const app = createApp({ config: buildConfig({ PROXY_SECRET: SECRET }), logger: log, prisma: createFakePrisma() });
      const res = await login(app, '1.1.1.1');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(written.join('')).toContain('/api/auth/login');
      expect(written.join('')).not.toContain(SECRET);
    });
  });

  it('rejects an expired access token', async () => {
    const prisma = createFakePrisma();
    const app = createApp({ config: buildConfig(), logger: silent, prisma });
    await request(app).post('/api/auth/register').send({ email: 'exp@example.com', password: PASSWORD, displayName: 'Exp' });
    const user = prisma.user.rows[0];
    const expired = jwt.sign(
      { role: 'USER', sid: 'x', exp: Math.floor(Date.now() / 1000) - 60 },
      JWT,
      { subject: user.id, issuer: 'krikbuzz-api', audience: 'krikbuzz-web', algorithm: 'HS256' },
    );
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
  });

  it('error logs contain no database host or credentials', async () => {
    const lines = [];
    const capture = pino({ level: 'info' }, { write: (s) => lines.push(s) });
    const prisma = createFakePrisma();
    prisma.user.findUnique = async () => {
      throw new Error('connect ECONNREFUSED postgresql://neondb_owner:TOPSECRET@ep-leak.neon.tech/db');
    };
    const app = createApp({ config: buildConfig(), logger: capture, prisma });
    const token = jwt.sign({ role: 'USER', sid: 'sid-1' }, JWT, {
      subject: 'user-1', expiresIn: '5m', issuer: 'krikbuzz-api', audience: 'krikbuzz-web', algorithm: 'HS256',
    });
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(500);
    const logged = lines.join('\n');
    expect(logged).toContain('unhandled error');
    expect(logged).not.toContain('TOPSECRET');
    expect(logged).not.toContain('ep-leak');
    expect(logged).not.toContain('neon.tech');
  });

  it('safeError reduces driver errors to class and code, and scrubs URLs elsewhere', () => {
    const driver = safeError({ name: 'PrismaClientInitializationError', code: 'P1001', message: "Can't reach postgresql://u:p@h/db" });
    expect(driver).toEqual({ name: 'PrismaClientInitializationError', code: 'P1001', message: 'PrismaClientInitializationError (see error code)' });
    const plain = safeError(new Error('failed calling https://api.example.com/secret?key=abc'));
    expect(plain.message).not.toContain('secret');
    expect(plain.message).toContain('[url]');
  });
});

describe('atomic rotation and transactional audit (failure injection)', () => {
  async function loggedIn(email) {
    const prisma = createFakePrisma();
    const auth = buildAuth({ config: buildConfig(), prisma, logger: silent });
    await auth.service.register({ email, password: PASSWORD, displayName: 'Atom', requestId: 'r' });
    const { refreshToken } = await auth.service.login({ email, password: PASSWORD, requestId: 'r' });
    return { prisma, auth, refreshToken };
  }

  it('successor creation failure: old token stays live, nothing is stranded, retry succeeds', async () => {
    const { prisma, auth, refreshToken } = await loggedIn('create-fail@example.com');
    const before = prisma.refreshToken.rows.map((r) => ({ id: r.id, revokedAt: r.revokedAt, replacedById: r.replacedById }));
    prisma.injectFailure('refreshToken.create');
    await expect(auth.service.refresh({ refreshToken, requestId: 'r' })).rejects.toThrow(/injected failure/);
    expect(prisma.refreshToken.rows.map((r) => ({ id: r.id, revokedAt: r.revokedAt, replacedById: r.replacedById }))).toEqual(before);
    const retry = await auth.service.refresh({ refreshToken, requestId: 'r' });
    expect(retry.accessToken).toBeTruthy();
  });

  it('successor linking failure: the claim rolls back, old token stays live, retry succeeds', async () => {
    const { prisma, auth, refreshToken } = await loggedIn('link-fail@example.com');
    const before = prisma.refreshToken.rows.length;
    prisma.injectFailure('refreshToken.update');
    await expect(auth.service.refresh({ refreshToken, requestId: 'r' })).rejects.toThrow(/injected failure/);
    const old = prisma.refreshToken.rows[0];
    expect(old.revokedAt).toBeNull();
    expect(old.replacedById).toBeNull();
    expect(prisma.refreshToken.rows).toHaveLength(before);
    expect((await auth.service.refresh({ refreshToken, requestId: 'r' })).accessToken).toBeTruthy();
  });

  it('exactly one successor per old token under 25 simultaneous refreshes', async () => {
    const { prisma, auth, refreshToken } = await loggedIn('one-successor@example.com');
    const before = prisma.refreshToken.rows.length;
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => auth.service.refresh({ refreshToken, requestId: 'r' })),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(prisma.refreshToken.rows.length - before).toBe(1);
    const old = prisma.refreshToken.rows[0];
    const successors = prisma.refreshToken.rows.filter((r) => r.replacedById === old.replacedById);
    expect(successors).toHaveLength(1);
    expect(prisma.refreshToken.rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
  });

  it('grace replay leaves no audit record and does not revoke the family', async () => {
    const { prisma, auth, refreshToken } = await loggedIn('grace-audit@example.com');
    const rotated = await auth.service.refresh({ refreshToken, requestId: 'r' });
    await expect(auth.service.refresh({ refreshToken, requestId: 'r' })).rejects.toMatchObject({ code: 'SESSION_ROTATING' });
    expect(prisma.auditLog.rows.some((r) => r.action === 'AUTH_REFRESH_REUSE')).toBe(false);
    expect((await auth.service.refresh({ refreshToken: rotated.refreshToken, requestId: 'r' })).accessToken).toBeTruthy();
  });

  it('replay after the window records one reuse audit; repeated presentations add none', async () => {
    const clock = { t: Date.parse('2026-12-25T10:00:00Z') };
    const prisma = createFakePrisma();
    const tokens = createTokenService({ jwtSecret: 'j'.repeat(40), refreshSecret: 'r'.repeat(40), accessTtl: '15m', refreshTtl: '7d' });
    const auth = createAuthService({
      prisma, passwords: createPasswordService({ rounds: 10 }), tokens,
      audit: createAuditService(prisma), now: () => new Date(clock.t),
    });
    await auth.register({ email: 'dedupe@example.com', password: PASSWORD, displayName: 'De', requestId: 'r' });
    const { refreshToken } = await auth.login({ email: 'dedupe@example.com', password: PASSWORD, requestId: 'r' });
    await auth.refresh({ refreshToken, requestId: 'r' });
    clock.t += REFRESH_GRACE_MS + 1000;
    await expect(auth.refresh({ refreshToken, requestId: 'r' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    await expect(auth.refresh({ refreshToken, requestId: 'r' })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    const reuse = prisma.auditLog.rows.filter((r) => r.action === 'AUTH_REFRESH_REUSE');
    expect(reuse).toHaveLength(1);
    expect(reuse[0].after.tokensRevoked ?? reuse[0].after.reason).toBeTruthy();
  });

  it('registration: an audit-write failure rolls back the account creation', async () => {
    const prisma = createFakePrisma();
    const auth = buildAuth({ config: buildConfig(), prisma, logger: silent });
    prisma.injectFailure('auditLog.create');
    await expect(auth.service.register({ email: 'rollback@example.com', password: PASSWORD, displayName: 'Rb', requestId: 'r' }))
      .rejects.toThrow(/injected failure/);
    expect(prisma.user.rows).toHaveLength(0);
  });

  it('login: an audit-write failure issues no session', async () => {
    const { prisma, auth } = await loggedIn('login-audit@example.com');
    const sessionsBefore = prisma.refreshToken.rows.length;
    prisma.injectFailure('auditLog.create');
    await expect(auth.service.login({ email: 'login-audit@example.com', password: PASSWORD, requestId: 'r' }))
      .rejects.toThrow(/injected failure/);
    expect(prisma.refreshToken.rows).toHaveLength(sessionsBefore);
  });

  it('bootstrap: an audit-write failure leaves no Super Admin behind', async () => {
    const prisma = createFakePrisma();
    prisma.injectFailure('auditLog.create');
    await expect(bootstrapSuperAdmin({ prisma, email: 'root@example.com', password: PASSWORD })).rejects.toThrow(/injected failure/);
    expect(prisma.user.rows).toHaveLength(0);
  });

  it('registration returns the same response and hashes the password for new and existing emails', async () => {
    const prisma = createFakePrisma();
    const passwords = createPasswordService({ rounds: 10 });
    let hashCalls = 0;
    const hash = passwords.hash;
    passwords.hash = (p) => { hashCalls += 1; return hash(p); };
    const tokens = createTokenService({ jwtSecret: 'j'.repeat(40), refreshSecret: 'r'.repeat(40), accessTtl: '15m', refreshTtl: '7d' });
    const auth = createAuthService({ prisma, passwords, tokens, audit: createAuditService(prisma) });
    const fresh = await auth.register({ email: 'new@example.com', password: PASSWORD, displayName: 'New', requestId: 'r' });
    const existing = await auth.register({ email: 'new@example.com', password: PASSWORD, displayName: 'New', requestId: 'r' });
    expect(existing).toEqual(fresh);
    expect(hashCalls).toBe(2);
    expect(prisma.user.rows).toHaveLength(1);
  });
});

describe('password service', () => {
  it('verifies correct and rejects incorrect passwords', async () => {
    const svc = createPasswordService({ rounds: 10 });
    const hash = await svc.hash(PASSWORD);
    expect(await svc.verify(PASSWORD, hash)).toBe(true);
    expect(await svc.verify('wrong-password-1', hash)).toBe(false);
  });
});
