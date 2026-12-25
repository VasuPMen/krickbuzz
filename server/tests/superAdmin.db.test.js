import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import pino from 'pino';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { bootstrapSuperAdmin } from '../src/services/bootstrap.service.js';
import { createPasswordService } from '../src/security/password.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';

// Phase 4 integration tests against PostgreSQL. Run ONLY when TEST_DATABASE_URL points at a disposable
// branch. They never read DATABASE_URL.
const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const PASSWORD = 'correct-horse-battery';
const silent = pino({ level: 'silent' });

function cookieFrom(res) {
  const entry = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('kb_refresh='));
  return entry ? entry.split(';')[0] : null;
}

describeDb('Phase 4 platform management against PostgreSQL', () => {
  let db;
  let app;
  let superAdminId;
  let superAdminToken;
  const tag = `p4${Date.now()}`;
  const email = (name) => `${name}-${tag}@test.local`;

  const bearer = (token) => ({ Authorization: `Bearer ${token}` });

  async function signIn(address) {
    const res = await request(app).post('/api/auth/login').send({ email: address, password: PASSWORD });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { token: res.body.accessToken, cookie: cookieFrom(res) };
  }

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    app = createApp({
      config: loadEnv({
        NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET,
        BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000',
      }),
      logger: silent,
      prisma: db,
    });
    // Each run creates its own Super Admin (the bootstrap refuses if one already exists on the branch,
    // so the test uses a fresh branch; if one exists, we sign in as the existing one only if we created it).
    const existing = await db.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
    if (!existing) {
      await bootstrapSuperAdmin({ prisma: db, email: email('root'), password: PASSWORD, passwords: createPasswordService({ rounds: 10 }) });
    }
    const root = await db.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
    superAdminId = root.id;
    superAdminToken = (await signIn(root.email)).token;
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('Super Admin creates an Admin; the row and audit record are committed with the right fields', async () => {
    const address = email('admin-create');
    const res = await request(app).post('/api/super-admin/admins').set(bearer(superAdminToken))
      .send({ email: address, password: PASSWORD, displayName: 'Ada' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const row = await db.user.findUnique({ where: { email: address } });
    expect(row.role).toBe('ADMIN');
    expect(row.createdById).toBe(superAdminId);
    const audit = await db.auditLog.findFirst({ where: { action: 'SUPER_ADMIN_CREATE_ADMIN', targetId: row.id } });
    expect(audit).toMatchObject({ actorId: superAdminId, targetType: 'User', result: 'SUCCESS' });
    expect(audit.after).toEqual({ role: 'ADMIN', status: 'ACTIVE' });
  });

  it('an Admin cannot create or manage another Admin, and cannot modify a Super Admin', async () => {
    const adminAddress = email('admin-limits');
    await request(app).post('/api/super-admin/admins').set(bearer(superAdminToken))
      .send({ email: adminAddress, password: PASSWORD, displayName: 'Limits' }).expect(201);
    const adminToken = (await signIn(adminAddress)).token;
    const other = await db.user.findFirst({ where: { role: 'ADMIN', email: { not: adminAddress } } });

    expect((await request(app).post('/api/super-admin/admins').set(bearer(adminToken))
      .send({ email: email('new-admin'), password: PASSWORD, displayName: 'Nope' })).status).toBe(403);
    if (other) {
      expect((await request(app).patch(`/api/super-admin/users/${other.id}`).set(bearer(adminToken)).send({ status: 'SUSPENDED' })).status).toBe(403);
    }
    expect((await request(app).patch(`/api/super-admin/users/${superAdminId}`).set(bearer(adminToken)).send({ displayName: 'x' })).status).toBe(403);
    expect((await db.user.findUnique({ where: { id: superAdminId } })).displayName).not.toBe('x');
  });

  it('a Super Admin cannot suspend itself; the denial is audited with actor and target', async () => {
    const res = await request(app).patch(`/api/super-admin/users/${superAdminId}`).set(bearer(superAdminToken)).send({ status: 'SUSPENDED' });
    expect(res.status).toBe(403);
    expect((await db.user.findUnique({ where: { id: superAdminId } })).status).toBe('ACTIVE');
    const audit = await db.auditLog.findFirst({ where: { action: 'SUSPEND_ACCOUNT', result: 'DENIED', targetId: superAdminId } });
    expect(audit).toMatchObject({ actorId: superAdminId, targetType: 'User' });
    expect(audit.after).toEqual({ reason: 'self_management' });
  });

  it('suspension revokes sessions atomically with the status change', async () => {
    const address = email('suspend-me');
    await request(app).post('/api/super-admin/admins').set(bearer(superAdminToken))
      .send({ email: address, password: PASSWORD, displayName: 'Suspend' }).expect(201);
    const session = await signIn(address);
    const row = await db.user.findUnique({ where: { email: address } });
    const res = await request(app).patch(`/api/super-admin/users/${row.id}`).set(bearer(superAdminToken)).send({ status: 'SUSPENDED' });
    expect(res.status).toBe(200);
    expect((await db.user.findUnique({ where: { id: row.id } })).status).toBe('SUSPENDED');
    expect(await db.refreshToken.count({ where: { userId: row.id, revokedAt: null } })).toBe(0);
    expect((await request(app).get('/api/auth/me').set(bearer(session.token))).status).toBe(401);
    const audit = await db.auditLog.findFirst({ where: { action: 'SUSPEND_ACCOUNT', result: 'SUCCESS', targetId: row.id } });
    expect(audit.before).toEqual({ status: 'ACTIVE', displayName: 'Suspend' });
    expect(audit.after.status).toBe('SUSPENDED');
    expect(audit.after.tokensRevoked).toBeGreaterThan(0);
  });

  it('a failed audit write during suspension rolls back the status change and the session revocation', async () => {
    const address = email('rollback-suspend');
    await request(app).post('/api/super-admin/admins').set(bearer(superAdminToken))
      .send({ email: address, password: PASSWORD, displayName: 'Rollback' }).expect(201);
    const session = await signIn(address);
    const row = await db.user.findUnique({ where: { email: address } });
    const liveBefore = await db.refreshToken.count({ where: { userId: row.id, revokedAt: null } });

    // Fault: a trigger that fails only the SUSPEND_ACCOUNT audit insert, while the switch is on.
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "KbP4Fault" (name TEXT PRIMARY KEY, "on" BOOLEAN NOT NULL DEFAULT FALSE)`);
    await db.$executeRawUnsafe(`INSERT INTO "KbP4Fault" (name, "on") VALUES ('suspend_audit', TRUE) ON CONFLICT (name) DO UPDATE SET "on" = TRUE`);
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION kb_p4_fault() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF NEW.action = 'SUSPEND_ACCOUNT' AND EXISTS (SELECT 1 FROM "KbP4Fault" WHERE name = 'suspend_audit' AND "on") THEN
          RAISE EXCEPTION 'injected fault: suspend_audit';
        END IF;
        RETURN NEW;
      END $f$`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p4_fault ON "AuditLog"`);
    await db.$executeRawUnsafe(`CREATE TRIGGER kb_p4_fault BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION kb_p4_fault()`);
    try {
      const res = await request(app).patch(`/api/super-admin/users/${row.id}`).set(bearer(superAdminToken)).send({ status: 'SUSPENDED' });
      expect(res.status).toBe(500);
      expect((await db.user.findUnique({ where: { id: row.id } })).status).toBe('ACTIVE');
      expect(await db.refreshToken.count({ where: { userId: row.id, revokedAt: null } })).toBe(liveBefore);
      expect((await request(app).get('/api/auth/me').set(bearer(session.token))).status).toBe(200);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p4_fault ON "AuditLog"`);
      await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS kb_p4_fault()`);
      await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "KbP4Fault"`);
    }
  });

  it('reactivation does not restore revoked sessions', async () => {
    const address = email('reactivate');
    await request(app).post('/api/super-admin/admins').set(bearer(superAdminToken))
      .send({ email: address, password: PASSWORD, displayName: 'React' }).expect(201);
    const session = await signIn(address);
    const row = await db.user.findUnique({ where: { email: address } });
    await request(app).patch(`/api/super-admin/users/${row.id}`).set(bearer(superAdminToken)).send({ status: 'SUSPENDED' }).expect(200);
    await request(app).patch(`/api/super-admin/users/${row.id}`).set(bearer(superAdminToken)).send({ status: 'ACTIVE' }).expect(200);
    expect((await request(app).get('/api/auth/me').set(bearer(session.token))).status).toBe(401);
    expect(await db.refreshToken.count({ where: { userId: row.id, revokedAt: null } })).toBe(0);
  });

  it('explicit session revocation ends sessions and keeps the account active', async () => {
    const address = email('revoke-explicit');
    await request(app).post('/api/super-admin/admins').set(bearer(superAdminToken))
      .send({ email: address, password: PASSWORD, displayName: 'Rev' }).expect(201);
    const session = await signIn(address);
    const row = await db.user.findUnique({ where: { email: address } });
    const res = await request(app).post(`/api/super-admin/users/${row.id}/revoke-sessions`).set(bearer(superAdminToken));
    expect(res.status).toBe(200);
    expect(res.body.revoked).toBeGreaterThan(0);
    expect((await request(app).get('/api/auth/me').set(bearer(session.token))).status).toBe(401);
    expect((await db.user.findUnique({ where: { id: row.id } })).status).toBe('ACTIVE');
  });

  it('audit records cannot be changed through the application API or directly in SQL', async () => {
    const entry = await db.auditLog.findFirst({ where: { action: 'SUPER_ADMIN_CREATE_ADMIN' } });
    const apiTry = await request(app).patch(`/api/super-admin/audit-logs/${entry.id}`).set(bearer(superAdminToken)).send({ result: 'FAILURE' });
    expect(apiTry.status).toBe(404);
    await expect(db.$executeRaw`UPDATE "AuditLog" SET "result" = 'FAILURE' WHERE "id" = ${entry.id}`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`DELETE FROM "AuditLog" WHERE "id" = ${entry.id}`).rejects.toThrow(/append-only/);
  });

  it('platform counts match the actual database records', async () => {
    const res = await request(app).get('/api/super-admin/overview').set(bearer(superAdminToken));
    expect(res.status).toBe(200);
    expect(res.body.accounts.admins).toBe(await db.user.count({ where: { role: 'ADMIN' } }));
    expect(res.body.accounts.users).toBe(await db.user.count({ where: { role: 'USER' } }));
    expect(res.body.accounts.suspended).toBe(await db.user.count({ where: { status: 'SUSPENDED' } }));
    expect(res.body.platform).toEqual({
      tournaments: await db.tournament.count(),
      teams: await db.team.count(),
      players: await db.player.count(),
      matches: await db.match.count(),
    });
  });

  it('configuration creates, updates and validates values with upsert semantics', async () => {
    const key = `p4.test_${tag.slice(-6)}`;
    const created = await request(app).put(`/api/super-admin/configuration/${key}`).set(bearer(superAdminToken)).send({ value: { limit: 5 } });
    expect(created.status).toBe(200);
    const updated = await request(app).put(`/api/super-admin/configuration/${key}`).set(bearer(superAdminToken)).send({ value: { limit: 9 } });
    expect(updated.status).toBe(200);
    expect(await db.platformConfiguration.count({ where: { key } })).toBe(1);
    const row = await db.platformConfiguration.findUnique({ where: { key } });
    expect(row.value).toEqual({ limit: 9 });
    expect(row.updatedById).toBe(superAdminId);
    const audit = await db.auditLog.findFirst({ where: { action: 'SUPER_ADMIN_SET_CONFIG', targetId: key }, orderBy: { createdAt: 'desc' } });
    expect(audit.before).toEqual({ value: { limit: 5 } });
    expect(audit.after).toEqual({ value: { limit: 9 } });
    expect((await request(app).put(`/api/super-admin/configuration/${key}_secret`).set(bearer(superAdminToken)).send({ value: 1 })).status).toBe(422);
    expect((await request(app).put(`/api/super-admin/configuration/${key}`).set(bearer(superAdminToken)).send({})).status).toBe(422);
  });
});
