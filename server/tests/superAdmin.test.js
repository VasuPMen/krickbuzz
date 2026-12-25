import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import pino from 'pino';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { createFakePrisma } from './helpers/fakePrisma.js';
import { bootstrapSuperAdmin } from '../src/services/bootstrap.service.js';
import { createPasswordService } from '../src/security/password.js';

const silent = pino({ level: 'silent' });
const PASSWORD = 'correct-horse-battery';
const CLIENT = { 'X-Krikbuzz-Client': 'web' };

function config() {
  return loadEnv({
    NODE_ENV: 'test', JWT_SECRET: 'j'.repeat(40), REFRESH_TOKEN_SECRET: 'r'.repeat(40),
    BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000',
  });
}

function cookieFrom(res) {
  const entry = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('kb_refresh='));
  return entry ? entry.split(';')[0] : null;
}

async function signIn(app, email) {
  const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return { accessToken: res.body.accessToken, cookie: cookieFrom(res) };
}

describe('Super Admin platform management (Phase 4)', () => {
  let prisma;
  let app;
  let superAdmin;

  beforeEach(async () => {
    prisma = createFakePrisma();
    app = createApp({ config: config(), logger: silent, prisma });
    await bootstrapSuperAdmin({ prisma, email: 'root@example.com', password: PASSWORD, passwords: createPasswordService({ rounds: 10 }) });
    superAdmin = await signIn(app, 'root@example.com');
  });

  const auth = (token) => ({ Authorization: `Bearer ${token}` });

  async function createAdmin(email = 'admin@example.com') {
    const res = await request(app).post('/api/super-admin/admins')
      .set(auth(superAdmin.accessToken))
      .send({ email, password: PASSWORD, displayName: 'Ada Admin' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.user;
  }

  describe('access control', () => {
    it('rejects requests without a token', async () => {
      const res = await request(app).get('/api/super-admin/overview');
      expect(res.status).toBe(401);
    });

    it('denies every platform route to an Admin', async () => {
      await createAdmin();
      const admin = await signIn(app, 'admin@example.com');
      const routes = [
        ['get', '/api/super-admin/overview'],
        ['get', '/api/super-admin/users'],
        ['get', '/api/super-admin/audit-logs'],
        ['get', '/api/super-admin/configuration'],
        ['get', '/api/super-admin/system-health'],
      ];
      for (const [method, path] of routes) {
        const res = await request(app)[method](path).set(auth(admin.accessToken));
        expect(res.status, path).toBe(403);
      }
    });

    it('denies platform routes to an ordinary user', async () => {
      await request(app).post('/api/auth/register').send({ email: 'fan@example.com', password: PASSWORD, displayName: 'Fan Club' });
      const fan = await signIn(app, 'fan@example.com');
      const res = await request(app).post('/api/super-admin/admins').set(auth(fan.accessToken))
        .send({ email: 'x@example.com', password: PASSWORD, displayName: 'Nope' });
      expect(res.status).toBe(403);
      expect(prisma.user.rows.some((u) => u.email === 'x@example.com')).toBe(false);
    });
  });

  describe('Admin accounts', () => {
    it('creates an Admin with the ADMIN role, ignoring any role sent by the client, and audits it', async () => {
      const res = await request(app).post('/api/super-admin/admins').set(auth(superAdmin.accessToken))
        .send({ email: 'Admin@Example.com', password: PASSWORD, displayName: 'Ada', role: 'SUPER_ADMIN' });
      expect(res.status).toBe(201);
      expect(res.body.user.role).toBe('ADMIN');
      expect(res.body.user.email).toBe('admin@example.com');
      expect(res.body.user).not.toHaveProperty('passwordHash');
      expect(prisma.auditLog.rows.some((r) => r.action === 'SUPER_ADMIN_CREATE_ADMIN' && r.result === 'SUCCESS')).toBe(true);
    });

    it('lets the new Admin sign in', async () => {
      await createAdmin();
      const admin = await signIn(app, 'admin@example.com');
      const me = await request(app).get('/api/auth/me').set(auth(admin.accessToken));
      expect(me.body.user.role).toBe('ADMIN');
    });

    it('returns 409 for a duplicate email and creates no second account', async () => {
      await createAdmin();
      const res = await request(app).post('/api/super-admin/admins').set(auth(superAdmin.accessToken))
        .send({ email: 'admin@example.com', password: PASSWORD, displayName: 'Again' });
      expect(res.status).toBe(409);
      expect(prisma.user.rows.filter((u) => u.email === 'admin@example.com')).toHaveLength(1);
    });

    it('rejects a weak password with field-level detail', async () => {
      const res = await request(app).post('/api/super-admin/admins').set(auth(superAdmin.accessToken))
        .send({ email: 'weak@example.com', password: 'short', displayName: 'Weak' });
      expect(res.status).toBe(422);
      expect(res.body.error.details[0].path).toBe('password');
    });
  });

  describe('suspension and session revocation', () => {
    it('suspending an Admin revokes its sessions immediately and audits the change', async () => {
      const admin = await createAdmin();
      const adminSession = await signIn(app, 'admin@example.com');
      const res = await request(app).patch(`/api/super-admin/users/${admin.id}`).set(auth(superAdmin.accessToken))
        .send({ status: 'SUSPENDED' });
      expect(res.status).toBe(200);
      expect(res.body.user.status).toBe('SUSPENDED');

      const me = await request(app).get('/api/auth/me').set(auth(adminSession.accessToken));
      expect(me.status).toBe(401);
      const refresh = await request(app).post('/api/auth/refresh').set(CLIENT).set('Cookie', adminSession.cookie);
      expect(refresh.status).not.toBe(200);
      const login = await request(app).post('/api/auth/login').send({ email: 'admin@example.com', password: PASSWORD });
      expect(login.status).toBe(403);

      const audit = prisma.auditLog.rows.find((r) => r.action === 'SUSPEND_ACCOUNT');
      expect(audit).toBeTruthy();
      expect(audit.after.tokensRevoked).toBeGreaterThan(0);
      expect(audit.before.status).toBe('ACTIVE');
    });

    it('reactivation does not restore revoked sessions; the user must sign in again', async () => {
      const admin = await createAdmin();
      const adminSession = await signIn(app, 'admin@example.com');
      await request(app).patch(`/api/super-admin/users/${admin.id}`).set(auth(superAdmin.accessToken)).send({ status: 'SUSPENDED' });
      await request(app).patch(`/api/super-admin/users/${admin.id}`).set(auth(superAdmin.accessToken)).send({ status: 'ACTIVE' });
      const me = await request(app).get('/api/auth/me').set(auth(adminSession.accessToken));
      expect(me.status).toBe(401);
      expect(prisma.auditLog.rows.some((r) => r.action === 'REACTIVATE_ACCOUNT')).toBe(true);
      expect((await signIn(app, 'admin@example.com')).accessToken).toBeTruthy();
    });

    it('revoke-sessions ends every session but leaves the account active', async () => {
      const admin = await createAdmin();
      const adminSession = await signIn(app, 'admin@example.com');
      const res = await request(app).post(`/api/super-admin/users/${admin.id}/revoke-sessions`).set(auth(superAdmin.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.revoked).toBeGreaterThan(0);
      const me = await request(app).get('/api/auth/me').set(auth(adminSession.accessToken));
      expect(me.status).toBe(401);
      expect(prisma.user.rows.find((u) => u.id === admin.id).status).toBe('ACTIVE');
    });

    it('a Super Admin cannot suspend itself, and the denial is audited', async () => {
      const self = prisma.user.rows.find((u) => u.email === 'root@example.com');
      const res = await request(app).patch(`/api/super-admin/users/${self.id}`).set(auth(superAdmin.accessToken))
        .send({ status: 'SUSPENDED' });
      expect(res.status).toBe(403);
      expect(prisma.user.rows.find((u) => u.id === self.id).status).toBe('ACTIVE');
      expect(prisma.auditLog.rows.some((r) => r.action === 'SUSPEND_ACCOUNT' && r.result === 'DENIED' && r.after.reason === 'self_management')).toBe(true);
    });

    it('a Super Admin cannot manage a peer Super Admin', async () => {
      const peer = prisma.user.createSync({
        email: 'peer@example.com', passwordHash: 'x', displayName: 'Peer', role: 'SUPER_ADMIN',
      });
      const res = await request(app).patch(`/api/super-admin/users/${peer.id}`).set(auth(superAdmin.accessToken))
        .send({ displayName: 'Changed Name' });
      expect(res.status).toBe(403);
      expect(prisma.user.rows.find((u) => u.id === peer.id).displayName).toBe('Peer');
    });

    it('updates a user display name and audits before and after', async () => {
      await request(app).post('/api/auth/register').send({ email: 'fan@example.com', password: PASSWORD, displayName: 'Fan Club' });
      const fan = prisma.user.rows.find((u) => u.email === 'fan@example.com');
      const res = await request(app).patch(`/api/super-admin/users/${fan.id}`).set(auth(superAdmin.accessToken))
        .send({ displayName: 'Fan Renamed' });
      expect(res.status).toBe(200);
      const audit = prisma.auditLog.rows.find((r) => r.action === 'SUPER_ADMIN_UPDATE_ACCOUNT');
      expect(audit.before.displayName).toBe('Fan Club');
      expect(audit.after.displayName).toBe('Fan Renamed');
    });

    it('returns 404 for an unknown account', async () => {
      const res = await request(app).patch('/api/super-admin/users/does-not-exist').set(auth(superAdmin.accessToken))
        .send({ status: 'SUSPENDED' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('USER_NOT_FOUND');
    });

    it('rejects an empty update body', async () => {
      const self = prisma.user.rows[0];
      const res = await request(app).patch(`/api/super-admin/users/${self.id}`).set(auth(superAdmin.accessToken)).send({});
      expect(res.status).toBe(422);
    });
  });

  describe('monitoring and audit views', () => {
    it('overview reports account, session and platform counts', async () => {
      await createAdmin();
      const res = await request(app).get('/api/super-admin/overview').set(auth(superAdmin.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.accounts.admins).toBe(1);
      expect(res.body.accounts.suspended).toBe(0);
      expect(res.body.activeSessions).toBeGreaterThan(0);
      expect(res.body.platform).toEqual({ tournaments: 0, teams: 0, players: 0, matches: 0 });
    });

    it('lists accounts with filters, pagination, and no password hashes', async () => {
      await createAdmin();
      const res = await request(app).get('/api/super-admin/users?role=ADMIN&page=1&pageSize=5').set(auth(superAdmin.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.items[0].role).toBe('ADMIN');
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash/);
    });

    it('rejects an oversized page size', async () => {
      const res = await request(app).get('/api/super-admin/users?pageSize=500').set(auth(superAdmin.accessToken));
      expect(res.status).toBe(422);
    });

    it('lists tournaments, teams, players and matches as paginated, possibly empty, results', async () => {
      for (const path of ['tournaments', 'teams', 'players', 'matches']) {
        const res = await request(app).get(`/api/super-admin/${path}`).set(auth(superAdmin.accessToken));
        expect(res.status, path).toBe(200);
        expect(res.body).toMatchObject({ items: [], total: 0, page: 1, pageSize: 20 });
      }
    });

    it('lists scoring operators with their active assignment counts', async () => {
      const operator = prisma.user.createSync({
        email: 'op@example.com', passwordHash: 'x', displayName: 'Op', role: 'SCORING_OPERATOR',
      });
      prisma.matchAssignment.createSync({ matchId: 'm1', operatorId: operator.id, assignedById: 'x', active: true });
      prisma.matchAssignment.createSync({ matchId: 'm2', operatorId: operator.id, assignedById: 'x', active: false });
      const res = await request(app).get('/api/super-admin/operators').set(auth(superAdmin.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.items[0]).toMatchObject({ email: 'op@example.com', activeAssignments: 1 });
    });

    it('filters the audit log by action and result', async () => {
      await createAdmin();
      const res = await request(app).get('/api/super-admin/audit-logs?action=SUPER_ADMIN_CREATE_ADMIN&result=SUCCESS')
        .set(auth(superAdmin.accessToken));
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeGreaterThan(0);
      expect(res.body.items.every((r) => r.action === 'SUPER_ADMIN_CREATE_ADMIN' && r.result === 'SUCCESS')).toBe(true);
    });

    it('reports system health with dependency checks', async () => {
      const res = await request(app).get('/api/super-admin/system-health').set(auth(superAdmin.accessToken));
      expect([200, 503]).toContain(res.status);
      expect(res.body.checks).toBeDefined();
      expect(res.body.liveness.status).toBe('ok');
    });
  });

  describe('platform configuration', () => {
    it('stores a value, returns it, and keeps the previous value in the audit record', async () => {
      const put1 = await request(app).put('/api/super-admin/configuration/match.overs_default').set(auth(superAdmin.accessToken))
        .send({ value: 20 });
      expect(put1.status).toBe(200);
      const put2 = await request(app).put('/api/super-admin/configuration/match.overs_default').set(auth(superAdmin.accessToken))
        .send({ value: 50 });
      expect(put2.status).toBe(200);
      const get = await request(app).get('/api/super-admin/configuration/match.overs_default').set(auth(superAdmin.accessToken));
      expect(get.body.value).toBe(50);
      const audit = prisma.auditLog.rows.filter((r) => r.action === 'SUPER_ADMIN_SET_CONFIG');
      expect(audit).toHaveLength(2);
      expect(audit[1].before.value).toBe(20);
      expect(audit[1].after.value).toBe(50);
    });

    it('rejects an invalid key, an oversized value, and a missing value', async () => {
      const badKey = await request(app).put('/api/super-admin/configuration/Bad-Key!').set(auth(superAdmin.accessToken)).send({ value: 1 });
      expect(badKey.status).toBe(422);
      for (const secretKey of ['payments.api_key', 'mail.smtp_password', 'auth.jwt_secret', 'vendor.token']) {
        const res = await request(app).put(`/api/super-admin/configuration/${secretKey}`).set(auth(superAdmin.accessToken)).send({ value: 'x' });
        expect(res.status, secretKey).toBe(422);
      }
      const big = await request(app).put('/api/super-admin/configuration/feature.big').set(auth(superAdmin.accessToken))
        .send({ value: 'x'.repeat(5000) });
      expect(big.status).toBe(422);
      const missing = await request(app).put('/api/super-admin/configuration/feature.none').set(auth(superAdmin.accessToken)).send({});
      expect(missing.status).toBe(422);
    });

    it('returns 404 for an unknown key', async () => {
      const res = await request(app).get('/api/super-admin/configuration/never.set').set(auth(superAdmin.accessToken));
      expect(res.status).toBe(404);
    });

    it('denies configuration writes to an Admin', async () => {
      await createAdmin();
      const admin = await signIn(app, 'admin@example.com');
      const res = await request(app).put('/api/super-admin/configuration/feature.x').set(auth(admin.accessToken)).send({ value: true });
      expect(res.status).toBe(403);
    });
  });
});
