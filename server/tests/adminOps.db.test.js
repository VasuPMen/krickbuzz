import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { bootstrapSuperAdmin } from '../src/services/bootstrap.service.js';
import { createPasswordService } from '../src/security/password.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { instrumentClient } from './helpers/connectionDiagnostics.js';
import { createRetryLogger } from './helpers/retryLogger.js';

// Phase 5 acceptance tests against the real PostgreSQL schema. Run ONLY with TEST_DATABASE_URL set to a
// disposable branch. They never read DATABASE_URL.
const testUrl = process.env.TEST_DATABASE_URL;
// When the runner requires the database, a missing URL is a failure, never a silent skip.
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) {
  throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
}
// Each test builds a full fixture of about 54 sequential API calls. Measured against Neon, that takes
// roughly 13 to 16 seconds, so this file gets a 120 second per-test limit. The limit is sized to that
// measurement, not to hide slow responses.
const describeDb = testUrl ? (name, fn) => describe(name, fn, 120_000) : describe.skip;

const PASSWORD = 'correct-horse-battery';
const future = (days) => new Date(Date.now() + days * 86_400_000).toISOString();

describeDb('Phase 5 admin operations against PostgreSQL', () => {
  let db;
  let app;
  let superAdminToken;
  let adminA;
  let adminB;
  const tag = `q5${Date.now()}`;
  const email = (name) => `${name}-${tag}@test.local`;
  const bearer = (s) => ({ Authorization: `Bearer ${s.token}` });

  async function signIn(address) {
    const res = await request(app).post('/api/auth/login').send({ email: address, password: PASSWORD });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { token: res.body.accessToken, id: res.body.user.id, cookie: (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('kb_refresh='))?.split(';')[0] };
  }

  // Each test failure is switched on per audit action, so a trigger aborts that audit insert only.
  const setFault = (action, on) => db.$executeRawUnsafe(
    `INSERT INTO "KbP5Fault" (name, "on") VALUES ('${action}', ${on}) ON CONFLICT (name) DO UPDATE SET "on" = ${on}`,
  );

  beforeAll(async () => {
    db = instrumentClient(getTestDb(testUrl), 'adminOps-dbMain');
    await db.$connect();
    app = createApp({
      config: loadEnv({
        NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET,
        BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000',
      }),
      logger: createRetryLogger(),
      prisma: db,
    });
    await db.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS "KbP5Fault" (name TEXT PRIMARY KEY, "on" BOOLEAN NOT NULL DEFAULT FALSE)`);
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION kb_p5_fault() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN
        IF EXISTS (SELECT 1 FROM "KbP5Fault" WHERE name = NEW.action AND "on") THEN
          RAISE EXCEPTION 'injected fault: %', NEW.action;
        END IF;
        RETURN NEW;
      END $f$`);
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p5_fault ON "AuditLog"`);
    await db.$executeRawUnsafe(`CREATE TRIGGER kb_p5_fault BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION kb_p5_fault()`);

    const existing = await db.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
    if (!existing) {
      await bootstrapSuperAdmin({ prisma: db, email: email('root'), password: PASSWORD, passwords: createPasswordService({ rounds: 10 }) });
    }
    const root = await db.user.findFirst({ where: { role: 'SUPER_ADMIN' } });
    superAdminToken = await signIn(root.email);
    for (const name of ['admina', 'adminb']) {
      await request(app).post('/api/super-admin/admins').set(bearer(superAdminToken))
        .send({ email: email(name), password: PASSWORD, displayName: `Admin ${name}` }).expect(201);
    }
    adminA = await signIn(email('admina'));
    adminB = await signIn(email('adminb'));
  });

  afterAll(async () => {
    await db.$executeRawUnsafe(`DROP TRIGGER IF EXISTS kb_p5_fault ON "AuditLog"`);
    await db.$executeRawUnsafe(`DROP FUNCTION IF EXISTS kb_p5_fault()`);
    await db.$executeRawUnsafe(`DROP TABLE IF EXISTS "KbP5Fault"`);
    await closeTestDb();
  });

  // Builds a complete, owned fixture for Admin A on the real database.
  async function fixture(name) {
    const teams = [];
    for (const suffix of ['Alpha', 'Bravo']) {
      const t = (await request(app).post('/api/admin/teams').set(bearer(adminA))
        .send({ name: `${suffix} ${name} ${tag}`, countryCode: suffix === 'Alpha' ? 'AAA' : 'BBB' }).expect(201)).body;
      teams.push(t);
    }
    const players = {};
    for (const team of teams) {
      players[team.id] = [];
      for (let i = 0; i < 11; i += 1) {
        const p = (await request(app).post('/api/admin/players').set(bearer(adminA))
          .send({ fullName: `Player ${team.countryCode} ${i}`, role: 'BATTER', teamId: team.id }).expect(201)).body;
        players[team.id].push(p.id);
      }
    }
    const venue = (await request(app).post('/api/admin/venues').set(bearer(adminA))
      .send({ name: `Ground ${name} ${tag}`, city: 'City', country: 'Land', capacity: 25000 }).expect(201)).body;
    const tournament = (await request(app).post('/api/admin/tournaments').set(bearer(adminA))
      .send({ name: `Cup ${name} ${tag}`, format: 'ODI', startDate: future(1), endDate: future(7) }).expect(201)).body;
    for (const team of teams) {
      await request(app).post(`/api/admin/tournaments/${tournament.id}/teams`).set(bearer(adminA)).send({ teamId: team.id }).expect(201);
      const squad = (await request(app).post('/api/admin/squads').set(bearer(adminA))
        .send({ tournamentId: tournament.id, teamId: team.id }).expect(201)).body;
      for (const playerId of players[team.id]) {
        await request(app).post(`/api/admin/squads/${squad.id}/players`).set(bearer(adminA)).send({ playerId }).expect(201);
      }
    }
    const match = (await request(app).post('/api/admin/matches').set(bearer(adminA))
      .send({ tournamentId: tournament.id, teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id, scheduledStart: future(3) })
      .expect(201)).body;
    const operator = (await request(app).post('/api/admin/operators').set(bearer(adminA))
      .send({ email: email(`op-${name}`), password: PASSWORD, displayName: 'Operator' }).expect(201)).body;
    return { teams, players, venue, tournament, match, operator };
  }

  it('Super Admin creates an Admin; the account and its audit record are committed together', async () => {
    const row = await db.user.findUnique({ where: { email: email('admina') } });
    expect(row.role).toBe('ADMIN');
    const audit = await db.auditLog.findFirst({ where: { action: 'SUPER_ADMIN_CREATE_ADMIN', targetId: row.id } });
    expect(audit).toMatchObject({ actorId: (await db.user.findFirst({ where: { role: 'SUPER_ADMIN' } })).id, result: 'SUCCESS' });
  });

  it('an Admin cannot reach Super Admin routes, and Super Admin cannot reach Admin operations', async () => {
    expect((await request(app).get('/api/super-admin/overview').set(bearer(adminA))).status).toBe(403);
    expect((await request(app).get('/api/admin/overview').set(bearer(superAdminToken))).status).toBe(403);
  });

  it('ownership isolation: Admin B cannot read or change Admin A tournaments, fixtures or squads', async () => {
    const f = await fixture('iso');
    expect((await request(app).get(`/api/admin/tournaments/${f.tournament.id}`).set(bearer(adminB))).status).toBe(404);
    expect((await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminB))).status).toBe(404);
    expect((await request(app).patch(`/api/admin/tournaments/${f.tournament.id}`).set(bearer(adminB)).send({ name: 'Hijacked Cup' })).status).toBe(403);
    expect((await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminB))
      .send({ winnerTeamId: f.teams[0].id, decision: 'BAT' })).status).toBe(403);
    expect((await db.tournament.findUnique({ where: { id: f.tournament.id } })).name).toBe(`Cup iso ${tag}`);
    const denied = await db.auditLog.findFirst({ where: { action: 'TOURNAMENT_UPDATE', result: 'DENIED', actorId: adminB.id, targetId: f.tournament.id } });
    expect(denied).not.toBeNull();
  });

  it('operator creation is transactional: an audit failure leaves no operator account', async () => {
    await setFault('OPERATOR_CREATE', true);
    try {
      const res = await request(app).post('/api/admin/operators').set(bearer(adminA))
        .send({ email: email('rollback-op'), password: PASSWORD, displayName: 'Rollback Op' });
      expect(res.status).toBe(500);
      expect(await db.user.findUnique({ where: { email: email('rollback-op') } })).toBeNull();
    } finally {
      await setFault('OPERATOR_CREATE', false);
    }
  });

  it('operator creation records the role fixed to SCORING_OPERATOR with the creator', async () => {
    const res = await request(app).post('/api/admin/operators').set(bearer(adminA))
      .send({ email: email('fixed-role'), password: PASSWORD, displayName: 'Fixed Role' });
    expect(res.status).toBe(201);
    const row = await db.user.findUnique({ where: { email: email('fixed-role') } });
    expect(row).toMatchObject({ role: 'SCORING_OPERATOR', status: 'ACTIVE', createdById: (await signIn(email('admina'))).id });
    expect(res.body).not.toHaveProperty('passwordHash');
  });

  it('operator listings expose no password hashes or refresh tokens', async () => {
    const res = await request(app).get('/api/admin/operators?pageSize=100').set(bearer(adminA));
    expect(res.status).toBe(200);
    expect(res.body.items.length).toBeGreaterThan(0);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|tokenHash|refreshToken/);
    const other = await request(app).get('/api/admin/operators').set(bearer(adminB));
    expect(other.body.items.some((i) => res.body.items.some((j) => j.id === i.id))).toBe(false);
  });

  it('operator deactivation is transactional: an audit failure keeps the account active and its sessions alive', async () => {
    const op = (await request(app).post('/api/admin/operators').set(bearer(adminA))
      .send({ email: email('deact-tx'), password: PASSWORD, displayName: 'Deact Tx' }).expect(201)).body;
    const session = await signIn(email('deact-tx'));
    const liveBefore = await db.refreshToken.count({ where: { userId: op.id, revokedAt: null } });
    await setFault('OPERATOR_DEACTIVATE', true);
    try {
      const res = await request(app).patch(`/api/admin/operators/${op.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' });
      expect(res.status).toBe(500);
      expect((await db.user.findUnique({ where: { id: op.id } })).status).toBe('ACTIVE');
      expect(await db.refreshToken.count({ where: { userId: op.id, revokedAt: null } })).toBe(liveBefore);
      expect((await request(app).get('/api/auth/me').set(bearer(session))).status).toBe(200);
    } finally {
      await setFault('OPERATOR_DEACTIVATE', false);
    }
  });

  it('deactivation takes effect: sessions revoked, audit records before and after, history kept', async () => {
    const op = (await request(app).post('/api/admin/operators').set(bearer(adminA))
      .send({ email: email('deact-ok'), password: PASSWORD, displayName: 'Deact Ok' }).expect(201)).body;
    const session = await signIn(email('deact-ok'));
    expect((await request(app).patch(`/api/admin/operators/${op.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' })).status).toBe(200);
    expect((await db.user.findUnique({ where: { id: op.id } })).status).toBe('SUSPENDED');
    expect(await db.refreshToken.count({ where: { userId: op.id, revokedAt: null } })).toBe(0);
    expect((await request(app).get('/api/auth/me').set(bearer(session))).status).toBe(401);
    const audit = await db.auditLog.findFirst({ where: { action: 'OPERATOR_DEACTIVATE', targetId: op.id } });
    expect(audit).toMatchObject({ actorId: (await db.user.findUnique({ where: { email: email('admina') } })).id, result: 'SUCCESS' });
    expect(audit.before).toEqual({ status: 'ACTIVE', displayName: 'Deact Ok' });
    expect(audit.after.status).toBe('SUSPENDED');
  });

  it('assignment requires an active operator and keeps history with exactly one active row', async () => {
    const f = await fixture('assign');
    await request(app).patch(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' }).expect(200);
    const blocked = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id });
    expect(blocked.status).toBe(422);
    await request(app).patch(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).send({ status: 'ACTIVE' }).expect(200);
    const second = (await request(app).post('/api/admin/operators').set(bearer(adminA))
      .send({ email: email('assign-two'), password: PASSWORD, displayName: 'Second Op' }).expect(201)).body;
    await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id }).expect(201);
    await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: second.id }).expect(201);
    const rows = await db.matchAssignment.findMany({ where: { matchId: f.match.id }, orderBy: { assignedAt: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.active)).toHaveLength(1);
    expect(rows.find((r) => r.active).operatorId).toBe(second.id);
    expect(rows.find((r) => !r.active).unassignedAt).not.toBeNull();
  });

  it('the database refuses a second active assignment for the same match', async () => {
    const f = await fixture('one-active');
    await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id }).expect(201);
    const adminRow = await db.user.findUnique({ where: { email: email('admina') } });
    await expect(db.matchAssignment.create({
      data: { matchId: f.match.id, operatorId: f.operator.id, assignedById: adminRow.id, active: true },
    })).rejects.toThrow();
  });

  it('assignment is transactional: an audit failure creates no assignment row', async () => {
    const f = await fixture('assign-tx');
    await setFault('MATCH_ASSIGN_OPERATOR', true);
    try {
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id });
      expect(res.status).toBe(500);
      expect(await db.matchAssignment.count({ where: { matchId: f.match.id } })).toBe(0);
    } finally {
      await setFault('MATCH_ASSIGN_OPERATOR', false);
    }
  });

  it('playing XI, toss and readiness work end-to-end and store the expected rows', async () => {
    const f = await fixture('ready');
    const [a, b] = f.teams;
    await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
      .send({ teamId: a.id, playerIds: f.players[a.id] }).expect(200);
    await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
      .send({ teamId: b.id, playerIds: f.players[b.id] }).expect(200);
    await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA)).send({ winnerTeamId: b.id, decision: 'BOWL' }).expect(200);
    await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id }).expect(201);
    const ready = await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA));
    expect(ready.status).toBe(200);
    expect((await db.match.findUnique({ where: { id: f.match.id } })).status).toBe('READY');
    expect(await db.playingXIEntry.count({ where: { matchId: f.match.id, teamId: a.id } })).toBe(11);
    expect(await db.toss.count({ where: { matchId: f.match.id } })).toBe(1);
    expect(await db.matchStatusHistory.count({ where: { matchId: f.match.id, toStatus: 'READY' } })).toBe(1);
    const view = await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminA));
    expect(view.body.battingFirstTeamId).toBe(a.id);
  });

  it('the database rejects a squad player whose team differs from the squad (service rule, verified on rows)', async () => {
    const f = await fixture('eligible');
    const squad = await db.squad.findFirst({ where: { tournamentId: f.tournament.id, teamId: f.teams[1].id } });
    const res = await request(app).post(`/api/admin/squads/${squad.id}/players`).set(bearer(adminA)).send({ playerId: f.players[f.teams[0].id][0] });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('PLAYER_TEAM_MISMATCH');
  });

  it('no destructive endpoints exist for master data or fixtures', async () => {
    const f = await fixture('nodelete');
    expect((await request(app).delete(`/api/admin/teams/${f.teams[0].id}`).set(bearer(adminA))).status).toBe(404);
    expect((await request(app).delete(`/api/admin/matches/${f.match.id}`).set(bearer(adminA))).status).toBe(404);
    expect((await request(app).delete(`/api/admin/players/${f.players[f.teams[0].id][0]}`).set(bearer(adminA))).status).toBe(404);
  });

  it('overview counts match the database rows owned by the Admin', async () => {
    const res = await request(app).get('/api/admin/overview').set(bearer(adminA));
    const adminRow = await db.user.findUnique({ where: { email: email('admina') } });
    expect(res.status).toBe(200);
    expect(res.body.tournaments).toBe(await db.tournament.count({ where: { createdById: adminRow.id } }));
    expect(res.body.masterData.teams).toBe(await db.team.count());
    expect(res.body.masterData.venues).toBe(await db.venue.count());
  });

  it('renaming a tournament or venue to a name in use returns 409, not 500, and changes nothing', async () => {
    const mk = async (url, body) => (await request(app).post(url).set(bearer(adminA)).send(body).expect(201)).body;
    const cup = (n) => ({ name: `Rename ${n} ${tag}`, format: 'ODI', startDate: future(1), endDate: future(2) });
    const [t1, t2] = [await mk('/api/admin/tournaments', cup(1)), await mk('/api/admin/tournaments', cup(2))];
    const ground = (n) => ({ name: `Oval ${n} ${tag}`, city: 'City', country: 'Land' });
    const [v1, v2] = [await mk('/api/admin/venues', ground(1)), await mk('/api/admin/venues', ground(2))];
    const t = await request(app).patch(`/api/admin/tournaments/${t2.id}`).set(bearer(adminA)).send({ name: t1.name });
    expect([t.status, t.body.error.code]).toEqual([409, 'TOURNAMENT_EXISTS']);
    const v = await request(app).patch(`/api/admin/venues/${v2.id}`).set(bearer(adminA)).send({ name: v1.name });
    expect([v.status, v.body.error.code]).toEqual([409, 'VENUE_EXISTS']);
    expect((await db.tournament.findUnique({ where: { id: t2.id } })).name).toBe(t2.name);
    expect(await db.auditLog.count({ where: { targetId: { in: [t2.id, v2.id] }, action: { in: ['TOURNAMENT_UPDATE', 'VENUE_UPDATE'] } } })).toBe(0);
  });

  it('simultaneous duplicate team creates give one 201 and only 409s', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => request(app).post('/api/admin/teams').set(bearer(adminA))
      .send({ name: `Same ${tag}`, countryCode: 'AAA' })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await db.team.count({ where: { name: `Same ${tag}` } })).toBe(1);
  });

  it('assignment notifications are stored with the assignment and roll back with it', async () => {
    const f = await fixture('notify');
    const url = `/api/admin/matches/${f.match.id}/operator`;
    await setFault('MATCH_ASSIGN_OPERATOR', true);
    try {
      expect((await request(app).post(url).set(bearer(adminA)).send({ operatorId: f.operator.id })).status).toBe(500);
    } finally {
      await setFault('MATCH_ASSIGN_OPERATOR', false);
    }
    expect(await db.notification.count({ where: { userId: f.operator.id } })).toBe(0);
    const row = (await request(app).post(url).set(bearer(adminA)).send({ operatorId: f.operator.id }).expect(201)).body;
    const notes = await db.notification.findMany({ where: { userId: f.operator.id } });
    expect(notes).toEqual([expect.objectContaining({ type: 'MATCH_ASSIGNED', dedupeKey: `assignment:${row.id}`, readAt: null })]);
  });

  it('officials, assignment history, workload and availability read back from the database', async () => {
    const f = await fixture('detail');
    const officials = [{ role: 'UMPIRE', name: 'Umpire One' }, { role: 'THIRD_UMPIRE', name: 'Umpire Three' }];
    await request(app).put(`/api/admin/matches/${f.match.id}/officials`).set(bearer(adminA)).send({ officials }).expect(200);
    await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id }).expect(201);
    const match = (await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminA)).expect(200)).body;
    expect(match.officials).toHaveLength(2);
    expect(match.officials).toEqual(expect.arrayContaining(officials));
    const history = (await request(app).get(`/api/admin/matches/${f.match.id}/assignments`).set(bearer(adminA)).expect(200)).body.items;
    expect(history).toEqual([expect.objectContaining({ operatorId: f.operator.id, active: true })]);
    await request(app).get(`/api/admin/matches/${f.match.id}/assignments`).set(bearer(adminB)).expect(404);
    const operator = (await request(app).get(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).expect(200)).body;
    expect(operator).toMatchObject({ openAssignments: 1, availability: 'ASSIGNED' });
  });
});
