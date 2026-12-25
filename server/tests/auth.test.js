import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import pino from 'pino';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { createFakePrisma } from './helpers/fakePrisma.js';

const silent = pino({ level: 'silent' });
const PASSWORD = 'correct-horse-battery';
const JWT_SECRET = 'j'.repeat(40);
const REFRESH_SECRET = 'r'.repeat(40);

function buildConfig(overrides = {}) {
  return loadEnv({
    NODE_ENV: 'test',
    JWT_SECRET,
    REFRESH_TOKEN_SECRET: REFRESH_SECRET,
    BCRYPT_ROUNDS: '10',
    AUTH_RATE_LIMIT_MAX: '1000',
    ...overrides,
  });
}

const CLIENT = { 'X-Krikbuzz-Client': 'web' };

function cookieFrom(res) {
  const header = res.headers['set-cookie'] ?? [];
  const entry = header.find((c) => c.startsWith('kb_refresh='));
  return entry ? entry.split(';')[0] : null;
}

describe('auth flow', () => {
  let prisma;
  let app;

  beforeEach(() => {
    prisma = createFakePrisma();
    app = createApp({ config: buildConfig(), logger: silent, prisma });
  });

  async function registerAndLogin(email = 'fan@example.com') {
    await request(app).post('/api/auth/register').send({ email, password: PASSWORD, displayName: 'Fan' });
    const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
    return res;
  }

  describe('registration', () => {
    it('creates a USER account and never accepts a client-supplied role', async () => {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: 'Fan@Example.com', password: PASSWORD, displayName: 'Fan', role: 'SUPER_ADMIN' });
      expect(res.status).toBe(202);
      expect(res.body.status).toBe('accepted');
      expect(res.body).not.toHaveProperty('user');
      expect(prisma.user.rows).toHaveLength(1);
      expect(prisma.user.rows[0].role).toBe('USER');
      expect(prisma.user.rows[0].email).toBe('fan@example.com');
    });

    it('returns the same response for a duplicate email and creates no second account', async () => {
      const first = await request(app).post('/api/auth/register').send({ email: 'a@b.co', password: PASSWORD, displayName: 'Ann' });
      const dup = await request(app).post('/api/auth/register').send({ email: 'a@b.co', password: PASSWORD, displayName: 'Ann' });
      expect(dup.status).toBe(first.status);
      expect(dup.body).toEqual(first.body);
      expect(prisma.user.rows).toHaveLength(1);
    });

    it('rejects a short password with field-level detail and no submitted values', async () => {
      const res = await request(app).post('/api/auth/register').send({ email: 'a@b.co', password: 'short', displayName: 'Ann' });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details[0].path).toBe('password');
      expect(JSON.stringify(res.body)).not.toContain('short');
    });

    it('stores a bcrypt hash, never the plain password', async () => {
      await request(app).post('/api/auth/register').send({ email: 'a@b.co', password: PASSWORD, displayName: 'Ann' });
      expect(prisma.user.rows[0].passwordHash).toMatch(/^\$2[aby]\$/);
      expect(JSON.stringify(prisma.user.rows)).not.toContain(PASSWORD);
    });
  });

  describe('login', () => {
    it('returns an access token and sets a hardened refresh cookie', async () => {
      const res = await registerAndLogin();
      expect(res.status).toBe(200);
      expect(typeof res.body.accessToken).toBe('string');
      expect(res.body.user.role).toBe('USER');
      const setCookie = res.headers['set-cookie'].find((c) => c.startsWith('kb_refresh='));
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/Path=\/api\/auth/);
      expect(setCookie).toMatch(/SameSite=Lax/i);
    });

    it('gives the same generic error for a wrong password and an unknown email', async () => {
      await registerAndLogin();
      const wrong = await request(app).post('/api/auth/login').send({ email: 'fan@example.com', password: 'wrong-password-1' });
      const unknown = await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: 'wrong-password-1' });
      expect(wrong.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.body.error.message).toBe(unknown.body.error.message);
    });

    it('records failed attempts in the audit log', async () => {
      await registerAndLogin();
      await request(app).post('/api/auth/login').send({ email: 'fan@example.com', password: 'wrong-password-1' });
      const failures = prisma.auditLog.rows.filter((r) => r.action === 'AUTH_LOGIN' && r.result === 'FAILURE');
      expect(failures.length).toBeGreaterThan(0);
    });

    it('refuses a suspended account even with the correct password', async () => {
      await registerAndLogin();
      prisma.user.rows[0].status = 'SUSPENDED';
      const res = await request(app).post('/api/auth/login').send({ email: 'fan@example.com', password: PASSWORD });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
    });
  });

  describe('access tokens', () => {
    it('authenticates /me with a valid token', async () => {
      const login = await registerAndLogin();
      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
      expect(res.status).toBe(200);
      expect(res.body.user.role).toBe('USER');
    });

    it('rejects a request with no token', async () => {
      const res = await request(app).get('/api/auth/me');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('rejects a tampered token', async () => {
      const login = await registerAndLogin();
      const parts = login.body.accessToken.split('.');
      const forged = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${forged}`);
      expect(res.status).toBe(401);
    });

    it('rejects an unsigned alg:none token', async () => {
      const unsigned = jwt.sign({ role: 'SUPER_ADMIN', sid: 'x' }, '', { algorithm: 'none', subject: 'any', issuer: 'krikbuzz-api', audience: 'krikbuzz-web' });
      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${unsigned}`);
      expect(res.status).toBe(401);
    });

    it('rejects a token signed with the wrong secret', async () => {
      const forged = jwt.sign({ role: 'SUPER_ADMIN', sid: 'x' }, 'z'.repeat(40), {
        subject: 'any', issuer: 'krikbuzz-api', audience: 'krikbuzz-web',
      });
      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${forged}`);
      expect(res.status).toBe(401);
    });

    it('uses the role stored in the database, not the role in the token', async () => {
      const login = await registerAndLogin();
      prisma.user.rows[0].role = 'ADMIN';
      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
      expect(res.body.user.role).toBe('ADMIN');
    });

    it('rejects the token of a suspended user immediately', async () => {
      const login = await registerAndLogin();
      prisma.user.rows[0].status = 'SUSPENDED';
      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
      expect(res.status).toBe(401);
    });
  });

  describe('refresh rotation', () => {
    it('issues a new refresh token and invalidates the old one', async () => {
      const login = await registerAndLogin();
      const oldCookie = cookieFrom(login);
      const res = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', oldCookie);
      expect(res.status).toBe(200);
      expect(cookieFrom(res)).not.toBe(oldCookie);
    });

    it('detects reuse of a rotated token and revokes the whole session', async () => {
      const login = await registerAndLogin();
      const originalCookie = cookieFrom(login);
      const rotated = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', originalCookie);
      const newCookie = cookieFrom(rotated);

      // Age the rotation past the grace window so the replay is treated as theft, not a double-submit.
      prisma.refreshToken.rows.forEach((r) => { if (r.revokedAt) r.revokedAt = new Date(Date.now() - 60_000); });

      // Replaying the original token (copied or stolen) must fail...
      const replay = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', originalCookie);
      expect(replay.status).toBe(401);
      expect(replay.body.error.code).toBe('SESSION_REVOKED');

      // ...and the legitimate newer token is revoked too.
      const legit = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', newCookie);
      expect(legit.status).toBe(401);
      expect(prisma.auditLog.rows.some((r) => r.action === 'AUTH_REFRESH_REUSE')).toBe(true);
    });

    it('revokes the access token of a revoked session on the next request', async () => {
      const login = await registerAndLogin();
      const cookie = cookieFrom(login);
      await request(app).post('/api/auth/logout').set(CLIENT).set('Cookie', cookie);
      const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${login.body.accessToken}`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SESSION_INVALID');
    });

    it('rejects refresh without the client header (CSRF guard)', async () => {
      const login = await registerAndLogin();
      const res = await request(app).post('/api/auth/refresh').set('Cookie', cookieFrom(login));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('CLIENT_HEADER_REQUIRED');
    });

    it('rejects an expired refresh token', async () => {
      const login = await registerAndLogin();
      prisma.refreshToken.rows.forEach((r) => { r.expiresAt = new Date(Date.now() - 1000); });
      const res = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookieFrom(login));
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('SESSION_EXPIRED');
    });

    it('rejects refresh with no cookie', async () => {
      const res = await request(app).post('/api/auth/refresh').set(CLIENT);
      expect(res.status).toBe(401);
    });
  });

  describe('logout', () => {
    it('revokes the session and clears the cookie', async () => {
      const login = await registerAndLogin();
      const res = await request(app).post('/api/auth/logout').set(CLIENT).set('Cookie', cookieFrom(login));
      expect(res.status).toBe(204);
      expect(res.headers['set-cookie'].join(';')).toMatch(/kb_refresh=;/);
      const after = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', cookieFrom(login));
      expect(after.status).toBe(401);
    });
  });
});

describe('authorization by role', () => {
  // A probe route guarded by authorize() to test the middleware in isolation.
  it('admits listed roles and rejects others with 403', async () => {
    const { authorize } = await import('../src/middleware/auth.js');
    const express = (await import('express')).default;
    const app = express();
    app.get('/probe', (req, res, next) => { req.user = { role: req.headers['x-role'] }; next(); }, authorize('ADMIN', 'SUPER_ADMIN'), (req, res) => res.json({ ok: true }));
    app.use((err, req, res, next) => res.status(err.statusCode ?? 500).json({ code: err.code }));

    expect((await request(app).get('/probe').set('x-role', 'ADMIN')).status).toBe(200);
    expect((await request(app).get('/probe').set('x-role', 'SUPER_ADMIN')).status).toBe(200);
    const denied = await request(app).get('/probe').set('x-role', 'USER');
    expect(denied.status).toBe(403);
    expect((await request(app).get('/probe').set('x-role', 'SCORING_OPERATOR')).status).toBe(403);
  });
});

describe('configuration and limits', () => {
  it('answers 503 when authentication secrets are not configured', async () => {
    const app = createApp({ config: loadEnv({ NODE_ENV: 'test' }), logger: silent, prisma: createFakePrisma() });
    const res = await request(app).post('/api/auth/login').send({ email: 'a@b.co', password: PASSWORD });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('AUTH_NOT_CONFIGURED');
  });

  it('rate-limits repeated login attempts with 429', async () => {
    const app = createApp({ config: buildConfig({ AUTH_RATE_LIMIT_MAX: '2' }), logger: silent, prisma: createFakePrisma() });
    const attempt = () => request(app).post('/api/auth/login').send({ email: 'a@b.co', password: 'wrong-password-1' });
    await attempt();
    await attempt();
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });

  it('sets security headers from helmet', async () => {
    const app = createApp({ config: buildConfig(), logger: silent, prisma: createFakePrisma() });
    const res = await request(app).get('/api/health/live');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
