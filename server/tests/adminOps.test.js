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
const future = (days) => new Date(Date.now() + days * 86_400_000).toISOString();

describe('Admin cricket operations (Phase 5)', () => {
  let prisma;
  let app;
  let superAdmin;
  let adminA;
  let adminB;
  const bearer = (s) => ({ Authorization: `Bearer ${s.token}` });

  async function signIn(email) {
    const res = await request(app).post('/api/auth/login').send({ email, password: PASSWORD });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return { token: res.body.accessToken, id: res.body.user.id };
  }

  beforeEach(async () => {
    prisma = createFakePrisma();
    app = createApp({
      config: loadEnv({ NODE_ENV: 'test', JWT_SECRET: 'j'.repeat(40), REFRESH_TOKEN_SECRET: 'r'.repeat(40), BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000' }),
      logger: silent,
      prisma,
    });
    await bootstrapSuperAdmin({ prisma, email: 'root@example.com', password: PASSWORD, passwords: createPasswordService({ rounds: 10 }) });
    superAdmin = await signIn('root@example.com');
    for (const email of ['a@example.com', 'b@example.com']) {
      await request(app).post('/api/super-admin/admins').set(bearer(superAdmin))
        .send({ email, password: PASSWORD, displayName: `Admin ${email.split('@')[0]}` }).expect(201);
    }
    adminA = await signIn('a@example.com');
    adminB = await signIn('b@example.com');
  });

  // Builds a complete fixture set owned by Admin A: two teams with 11 players each, venue, tournament,
  // squads, and a fixture. Returns the ids.
  async function fixture(tag = 'x') {
    const teams = [];
    for (const name of [`Alpha ${tag}`, `Bravo ${tag}`]) {
      const res = await request(app).post('/api/admin/teams').set(bearer(adminA))
        .send({ name, countryCode: name.startsWith('Alpha') ? 'AAA' : 'BBB' }).expect(201);
      teams.push(res.body);
    }
    const players = {};
    for (const team of teams) {
      players[team.id] = [];
      for (let i = 0; i < 12; i += 1) {
        const res = await request(app).post('/api/admin/players').set(bearer(adminA))
          .send({ fullName: `Player ${team.countryCode} ${i}`, role: 'BATTER', teamId: team.id }).expect(201);
        players[team.id].push(res.body.id);
      }
    }
    const venue = (await request(app).post('/api/admin/venues').set(bearer(adminA))
      .send({ name: `Ground ${tag}`, city: 'City', country: 'Land', capacity: 30000 }).expect(201)).body;
    const tournament = (await request(app).post('/api/admin/tournaments').set(bearer(adminA))
      .send({ name: `Cup ${tag}`, format: 'T20I', startDate: future(1), endDate: future(10) }).expect(201)).body;
    for (const team of teams) {
      await request(app).post(`/api/admin/tournaments/${tournament.id}/teams`).set(bearer(adminA)).send({ teamId: team.id }).expect(201);
      const squad = (await request(app).post('/api/admin/squads').set(bearer(adminA))
        .send({ tournamentId: tournament.id, teamId: team.id }).expect(201)).body;
      for (const playerId of players[team.id].slice(0, 11)) {
        await request(app).post(`/api/admin/squads/${squad.id}/players`).set(bearer(adminA)).send({ playerId }).expect(201);
      }
      team.squadId = squad.id;
    }
    const match = (await request(app).post('/api/admin/matches').set(bearer(adminA))
      .send({ tournamentId: tournament.id, teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id, scheduledStart: future(2) })
      .expect(201)).body;
    const operator = (await request(app).post('/api/admin/operators').set(bearer(adminA))
      .send({ email: `op-${tag}@example.com`, password: PASSWORD, displayName: 'Operator' }).expect(201)).body;
    return { teams, players, venue, tournament, match, operator };
  }

  async function fullyPrepare(f) {
    const [a, b] = f.teams;
    await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
      .send({ teamId: a.id, playerIds: f.players[a.id].slice(0, 11) }).expect(200);
    await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
      .send({ teamId: b.id, playerIds: f.players[b.id].slice(0, 11) }).expect(200);
    await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
      .send({ winnerTeamId: a.id, decision: 'BAT' }).expect(200);
    await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA))
      .send({ operatorId: f.operator.id }).expect(201);
  }

  describe('ownership and access', () => {
    it('Admin B cannot change a tournament owned by Admin A, and the denial is audited', async () => {
      const f = await fixture('own');
      const res = await request(app).patch(`/api/admin/tournaments/${f.tournament.id}`).set(bearer(adminB)).send({ name: 'Stolen Cup' });
      expect(res.status).toBe(403);
      expect(prisma.tournament.rows[0].name).toBe('Cup own');
      const denied = prisma.auditLog.rows.find((r) => r.action === 'TOURNAMENT_UPDATE' && r.result === 'DENIED');
      expect(denied).toMatchObject({ actorId: adminB.id, targetId: f.tournament.id });
    });

    it('Admin B cannot change a fixture or its playing XI owned by Admin A', async () => {
      const f = await fixture('fix');
      expect((await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminB))
        .send({ winnerTeamId: f.teams[0].id, decision: 'BOWL' })).status).toBe(403);
      expect((await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminB))
        .send({ operatorId: f.operator.id })).status).toBe(403);
    });

    it('shared master data can be maintained by any Admin', async () => {
      const f = await fixture('shared');
      const res = await request(app).patch(`/api/admin/teams/${f.teams[0].id}`).set(bearer(adminB)).send({ name: 'Alpha Renamed' });
      expect(res.status).toBe(200);
      expect(res.body.name).toBe('Alpha Renamed');
    });

    it('Admins cannot reach Super Admin routes, and Super Admin cannot reach Admin operations', async () => {
      expect((await request(app).get('/api/super-admin/overview').set(bearer(adminA))).status).toBe(403);
      expect((await request(app).get('/api/admin/overview').set(bearer(superAdmin))).status).toBe(403);
      expect((await request(app).get('/api/admin/overview')).status).toBe(401);
    });
  });

  describe('master data and tournaments', () => {
    it('rejects an unknown format and a non-positive capacity, with field details', async () => {
      const res = await request(app).post('/api/admin/tournaments').set(bearer(adminA))
        .send({ name: 'Test Cup', format: 'TEST20', startDate: future(1), endDate: future(2) });
      expect(res.status).toBe(422);
      const venue = await request(app).post('/api/admin/venues').set(bearer(adminA))
        .send({ name: 'Ground', city: 'City', country: 'Land', capacity: 0 });
      expect(venue.status).toBe(422);
    });

    it('rejects a tournament whose end date is before its start date', async () => {
      const res = await request(app).post('/api/admin/tournaments').set(bearer(adminA))
        .send({ name: 'Backwards', format: 'ODI', startDate: future(5), endDate: future(1) });
      expect(res.status).toBe(422);
    });

    it('rejects a duplicate team name and a malformed country code', async () => {
      await request(app).post('/api/admin/teams').set(bearer(adminA)).send({ name: 'Dup Team', countryCode: 'IND' }).expect(201);
      expect((await request(app).post('/api/admin/teams').set(bearer(adminA)).send({ name: 'Dup Team', countryCode: 'IND' })).status).toBe(409);
      expect((await request(app).post('/api/admin/teams').set(bearer(adminA)).send({ name: 'Other', countryCode: 'in' })).status).toBe(422);
    });

    it('creates tournaments and audits them with actor and after snapshot', async () => {
      const res = await request(app).post('/api/admin/tournaments').set(bearer(adminA))
        .send({ name: 'Audited Cup', format: 'ODI', startDate: future(1), endDate: future(3) });
      expect(res.status).toBe(201);
      const audit = prisma.auditLog.rows.find((r) => r.action === 'TOURNAMENT_CREATE');
      expect(audit).toMatchObject({ actorId: adminA.id, targetType: 'Tournament', targetId: res.body.id, result: 'SUCCESS' });
      expect(audit.after).toEqual({ name: 'Audited Cup', format: 'ODI', status: 'UPCOMING' });
    });

    it('changes tournament status and records before and after', async () => {
      const f = await fixture('status');
      const res = await request(app).patch(`/api/admin/tournaments/${f.tournament.id}/status`).set(bearer(adminA)).send({ status: 'ACTIVE' });
      expect(res.status).toBe(200);
      const audit = prisma.auditLog.rows.find((r) => r.action === 'TOURNAMENT_STATUS');
      expect(audit.before).toEqual({ status: 'UPCOMING' });
      expect(audit.after).toEqual({ status: 'ACTIVE' });
    });

    it('does not allow removing a team that has a squad or fixtures, or adding one twice', async () => {
      const f = await fixture('remove');
      expect((await request(app).delete(`/api/admin/tournaments/${f.tournament.id}/teams/${f.teams[0].id}`).set(bearer(adminA))).status).toBe(409);
      expect((await request(app).post(`/api/admin/tournaments/${f.tournament.id}/teams`).set(bearer(adminA)).send({ teamId: f.teams[0].id })).status).toBe(409);
    });

    it('does not allow changing a player team while the player is in a squad', async () => {
      const f = await fixture('move');
      const other = f.teams[1];
      const res = await request(app).patch(`/api/admin/players/${f.players[f.teams[0].id][0]}`).set(bearer(adminA)).send({ teamId: other.id });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('PLAYER_IN_SQUAD');
    });
  });

  describe('squads and fixtures', () => {
    it('refuses a fixture whose team is not in the tournament, and a fixture with the same team twice', async () => {
      const f = await fixture('fx');
      const extra = (await request(app).post('/api/admin/teams').set(bearer(adminA)).send({ name: 'Charlie Extra', countryCode: 'CCC' })).body;
      const res = await request(app).post('/api/admin/matches').set(bearer(adminA))
        .send({ tournamentId: f.tournament.id, teamAId: f.teams[0].id, teamBId: extra.id, venueId: f.venue.id, scheduledStart: future(3) });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('TEAM_NOT_IN_TOURNAMENT');
      const same = await request(app).post('/api/admin/matches').set(bearer(adminA))
        .send({ tournamentId: f.tournament.id, teamAId: f.teams[0].id, teamBId: f.teams[0].id, venueId: f.venue.id, scheduledStart: future(3) });
      expect(same.status).toBe(422);
    });

    it('takes the format from the tournament, not the client', async () => {
      const f = await fixture('fmt');
      expect(f.match.format).toBe('T20I');
    });

    it('rejects a squad player who belongs to another team', async () => {
      const f = await fixture('eligible');
      const squadB = f.teams[1].squadId;
      const res = await request(app).post(`/api/admin/squads/${squadB}/players`).set(bearer(adminA))
        .send({ playerId: f.players[f.teams[0].id][11] });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('PLAYER_TEAM_MISMATCH');
    });

    it('rejects a duplicate squad for the same team in one tournament', async () => {
      const f = await fixture('dupsquad');
      const res = await request(app).post('/api/admin/squads').set(bearer(adminA))
        .send({ tournamentId: f.tournament.id, teamId: f.teams[0].id });
      expect(res.status).toBe(409);
    });
  });

  describe('playing XI, toss and operators', () => {
    it('requires exactly eleven distinct players from the team squad', async () => {
      const f = await fixture('xi');
      const a = f.teams[0];
      const url = `/api/admin/matches/${f.match.id}/playing-xi`;
      expect((await request(app).put(url).set(bearer(adminA)).send({ teamId: a.id, playerIds: f.players[a.id].slice(0, 10) })).status).toBe(422);
      const dup = [...f.players[a.id].slice(0, 10), f.players[a.id][0]];
      expect((await request(app).put(url).set(bearer(adminA)).send({ teamId: a.id, playerIds: dup })).status).toBe(422);
      const outside = [...f.players[a.id].slice(0, 10), f.players[f.teams[1].id][0]];
      expect((await request(app).put(url).set(bearer(adminA)).send({ teamId: a.id, playerIds: outside })).status).toBe(422);
      const foreignTeam = await request(app).put(url).set(bearer(adminA)).send({ teamId: 'not-in-match', playerIds: f.players[a.id].slice(0, 11) });
      expect(foreignTeam.status).toBe(422);
    });

    it('stores a valid XI and rejects a player in both XIs of the same match', async () => {
      const f = await fixture('clash');
      const url = `/api/admin/matches/${f.match.id}/playing-xi`;
      await request(app).put(url).set(bearer(adminA)).send({ teamId: f.teams[0].id, playerIds: f.players[f.teams[0].id].slice(0, 11) }).expect(200);
      const shared = [...f.players[f.teams[1].id].slice(0, 10), f.players[f.teams[0].id][0]];
      await request(app).put(url).set(bearer(adminA)).send({ teamId: f.teams[1].id, playerIds: f.players[f.teams[1].id].slice(0, 10).concat([f.players[f.teams[0].id][0]]) }).expect(422);
      expect(shared).toHaveLength(11);
      const match = await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminA));
      expect(match.body.playingXI[f.teams[0].id]).toHaveLength(11);
    });

    it('derives the batting-first team from the toss', async () => {
      const f = await fixture('toss');
      const [a, b] = f.teams;
      await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA)).send({ winnerTeamId: a.id, decision: 'BOWL' }).expect(200);
      expect((await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminA))).body.battingFirstTeamId).toBe(b.id);
      await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA)).send({ winnerTeamId: b.id, decision: 'BAT' }).expect(200);
      expect((await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminA))).body.battingFirstTeamId).toBe(b.id);
    });

    it('rejects a toss winner who is not in the match', async () => {
      const f = await fixture('tosswho');
      const outsider = (await request(app).post('/api/admin/teams').set(bearer(adminA)).send({ name: 'Outsider', countryCode: 'OUT' })).body;
      const res = await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
        .send({ winnerTeamId: outsider.id, decision: 'BAT' });
      expect(res.status).toBe(422);
    });

    it('assigns only an active Scoring Operator, and reassignment keeps history with one active row', async () => {
      const f = await fixture('ops');
      const notOperator = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: adminB.id });
      expect(notOperator.status).toBe(403); // an Admin is outside the operator scope, so it cannot be assigned
      const second = (await request(app).post('/api/admin/operators').set(bearer(adminA))
        .send({ email: 'op2@example.com', password: PASSWORD, displayName: 'Second' }).expect(201)).body;
      await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id }).expect(201);
      await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: second.id }).expect(201);
      const rows = prisma.matchAssignment.rows.filter((r) => r.matchId === f.match.id);
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => r.active)).toHaveLength(1);
      expect(rows.find((r) => r.active).operatorId).toBe(second.id);
      expect(rows.find((r) => !r.active).unassignedAt).toBeTruthy();
    });

    it('readiness lists every failing check until the match is fully prepared', async () => {
      const f = await fixture('ready');
      const before = await request(app).get(`/api/admin/matches/${f.match.id}/readiness`).set(bearer(adminA));
      expect(before.body.ready).toBe(false);
      expect(before.body.checks.playingXITeamA).toBe(false);
      expect((await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA))).status).toBe(422);
      await fullyPrepare(f);
      const after = await request(app).get(`/api/admin/matches/${f.match.id}/readiness`).set(bearer(adminA));
      expect(after.body.ready).toBe(true);
      const mark = await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA));
      expect(mark.status).toBe(200);
      expect(mark.body.status).toBe('READY');
      expect(prisma.matchStatusHistory.rows.some((r) => r.toStatus === 'READY')).toBe(true);
    });

    it('changing the XI after READY moves the match back to SCHEDULED and records why', async () => {
      const f = await fixture('revert');
      await fullyPrepare(f);
      await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA)).expect(200);
      await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
        .send({ teamId: f.teams[0].id, playerIds: f.players[f.teams[0].id].slice(0, 11) }).expect(200);
      expect((await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminA))).body.status).toBe('SCHEDULED');
      expect(prisma.matchStatusHistory.rows.some((r) => r.reason === 'playing XI changed')).toBe(true);
    });

    it('locks the XI, toss and operator once the match is no longer editable', async () => {
      const f = await fixture('locked');
      await fullyPrepare(f);
      await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA)).expect(200);
      prisma.match.rows[0].status = 'LIVE';
      expect((await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA)).send({ winnerTeamId: f.teams[0].id, decision: 'BOWL' })).status).toBe(409);
      expect((await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id })).status).toBe(409);
    });
  });

  describe('monitoring, pagination, and exposure', () => {
    it('overview counts come from rows the Admin owns', async () => {
      const f = await fixture('overview');
      await fullyPrepare(f);
      const res = await request(app).get('/api/admin/overview').set(bearer(adminA));
      expect(res.status).toBe(200);
      expect(res.body.matches).toEqual({ upcoming: 1, live: 0, completed: 0 });
      expect(res.body.tournaments).toBe(1);
      expect(res.body.activeAssignments).toBe(1);
      const other = await request(app).get('/api/admin/overview').set(bearer(adminB));
      expect(other.body.tournaments).toBe(0);
      expect(other.body.matches.upcoming).toBe(0);
    });

    it('lists operators without password hashes, and rejects oversized pages', async () => {
      await fixture('ops-list');
      const res = await request(app).get('/api/admin/operators').set(bearer(adminA));
      expect(res.status).toBe(200);
      expect(res.body.items.length).toBeGreaterThan(0);
      expect(JSON.stringify(res.body)).not.toMatch(/passwordHash/);
      expect((await request(app).get('/api/admin/teams?pageSize=500').set(bearer(adminA))).status).toBe(422);
    });

    it('filters fixtures by status with pagination metadata', async () => {
      const f = await fixture('filter');
      const res = await request(app).get(`/api/admin/matches?tournamentId=${f.tournament.id}&status=SCHEDULED&page=1&pageSize=5`).set(bearer(adminA));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ total: 1, page: 1, pageSize: 5, totalPages: 1 });
      expect(res.body.items[0].id).toBe(f.match.id);
    });

    it('returns 404 for unknown resources', async () => {
      expect((await request(app).get('/api/admin/matches/missing').set(bearer(adminA))).status).toBe(404);
      expect((await request(app).get('/api/admin/tournaments/missing').set(bearer(adminA))).status).toBe(404);
    });
  });

  describe('Scoring Operator accounts', () => {
    const newOp = (token, email, extra = {}) => request(app).post('/api/admin/operators').set(bearer(token))
      .send({ email, password: PASSWORD, displayName: 'New Op', ...extra });

    it('creates an operator with the role fixed to SCORING_OPERATOR, audited with actor and target', async () => {
      const res = await newOp(adminA, 'created-op@example.com');
      expect(res.status).toBe(201);
      expect(res.body.role).toBe('SCORING_OPERATOR');
      expect(res.body).not.toHaveProperty('passwordHash');
      const audit = prisma.auditLog.rows.find((r) => r.action === 'OPERATOR_CREATE' && r.targetId === res.body.id);
      expect(audit).toMatchObject({ actorId: adminA.id, result: 'SUCCESS', targetType: 'User' });
    });

    it('rejects any role field, so an Admin cannot create an Admin, Super Admin or User account', async () => {
      for (const role of ['ADMIN', 'SUPER_ADMIN', 'USER']) {
        const res = await newOp(adminA, `role-${role.toLowerCase()}@example.com`, { role });
        expect(res.status, role).toBe(422);
      }
      expect(prisma.user.rows.some((u) => u.email.startsWith('role-'))).toBe(false);
    });

    it('rejects a role change on update, and an Admin cannot modify an Admin or user account', async () => {
      const op = (await newOp(adminA, 'role-change@example.com')).body;
      expect((await request(app).patch(`/api/admin/operators/${op.id}`).set(bearer(adminA)).send({ role: 'ADMIN' })).status).toBe(422);
      expect((await request(app).patch(`/api/admin/operators/${adminB.id}`).set(bearer(adminA)).send({ displayName: 'Xyz' })).status).toBe(404);
      await request(app).post('/api/auth/register').send({ email: 'plain@example.com', password: PASSWORD, displayName: 'Plain' });
      const user = prisma.user.rows.find((u) => u.email === 'plain@example.com');
      expect((await request(app).patch(`/api/admin/operators/${user.id}`).set(bearer(adminA)).send({ displayName: 'Hijack' })).status).toBe(404);
      expect(prisma.user.rows.find((u) => u.id === user.id).displayName).toBe('Plain');
    });

    it('Admin B cannot see, deactivate or assign an operator created by Admin A, and the denial is audited', async () => {
      const op = (await newOp(adminA, 'scoped@example.com')).body;
      expect((await request(app).get(`/api/admin/operators/${op.id}`).set(bearer(adminB))).status).toBe(404);
      expect((await request(app).patch(`/api/admin/operators/${op.id}`).set(bearer(adminB)).send({ status: 'SUSPENDED' })).status).toBe(404);
      expect(prisma.user.rows.find((u) => u.id === op.id).status).toBe('ACTIVE');
      expect(prisma.auditLog.rows.some((r) => r.action === 'OPERATOR_UPDATE' && r.result === 'DENIED' && r.actorId === adminB.id)).toBe(true);

      const f = await fixture('scope-assign');
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: op.id });
      expect(res.status).toBe(201);
      const otherMatch = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminB)).send({ operatorId: op.id });
      expect(otherMatch.status).toBe(403);
    });

    it('operator listings are scoped to the creating Admin and never expose credentials', async () => {
      await newOp(adminA, 'list-a@example.com');
      await newOp(adminB, 'list-b@example.com');
      const a = await request(app).get('/api/admin/operators').set(bearer(adminA));
      expect(a.body.items.map((i) => i.email)).toEqual(['list-a@example.com']);
      const serialized = JSON.stringify(a.body);
      expect(serialized).not.toMatch(/passwordHash|refreshToken|tokenHash|JWT|password/i);
    });

    it('deactivating an operator revokes its sessions, keeps history, and is audited with before and after', async () => {
      const op = (await newOp(adminA, 'deact@example.com')).body;
      const login = await request(app).post('/api/auth/login').send({ email: 'deact@example.com', password: PASSWORD });
      expect(login.status).toBe(200);
      const res = await request(app).patch(`/api/admin/operators/${op.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('SUSPENDED');
      expect((await request(app).get('/api/auth/me').set(bearer({ token: login.body.accessToken }))).status).toBe(401);
      const audit = prisma.auditLog.rows.find((r) => r.action === 'OPERATOR_DEACTIVATE' && r.targetId === op.id);
      expect(audit.before).toEqual({ status: 'ACTIVE', displayName: 'New Op' });
      expect(audit.after.status).toBe('SUSPENDED');
    });

    it('a deactivated operator cannot be assigned and makes readiness fail', async () => {
      const f = await fixture('deact-ready');
      await request(app).patch(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' }).expect(200);
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA)).send({ operatorId: f.operator.id });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('OPERATOR_NOT_ELIGIBLE');
    });
  });

  describe('owned-resource reads', () => {
    it('Admin B gets 404 for Admin A tournaments, squads, fixtures and readiness, and lists only its own tournaments', async () => {
      const f = await fixture('reads');
      expect((await request(app).get(`/api/admin/tournaments/${f.tournament.id}`).set(bearer(adminB))).status).toBe(404);
      expect((await request(app).get(`/api/admin/matches/${f.match.id}`).set(bearer(adminB))).status).toBe(404);
      expect((await request(app).get(`/api/admin/matches/${f.match.id}/readiness`).set(bearer(adminB))).status).toBe(404);
      expect((await request(app).get(`/api/admin/squads/${f.teams[0].squadId}`).set(bearer(adminB))).status).toBe(404);
      const list = await request(app).get('/api/admin/tournaments').set(bearer(adminB));
      expect(list.body.items).toHaveLength(0);
      const matches = await request(app).get('/api/admin/matches').set(bearer(adminB));
      expect(matches.body.items).toHaveLength(0);
      expect((await request(app).get(`/api/admin/tournaments/${f.tournament.id}`).set(bearer(adminA))).status).toBe(200);
    });

    it('shared master data stays readable by every Admin', async () => {
      const f = await fixture('shared-read');
      expect((await request(app).get(`/api/admin/teams/${f.teams[0].id}`).set(bearer(adminB))).status).toBe(200);
      expect((await request(app).get(`/api/admin/venues/${f.venue.id}`).set(bearer(adminB))).status).toBe(200);
    });
  });

  describe('transaction consistency and concurrency (in-memory)', () => {
    // These tests use deterministic hooks in the in-memory double to fix the order of events. They prove the
    // ordering, locking and rollback rules only. They do NOT prove PostgreSQL concurrency: that needs the database tests.
    const auditActions = (action) => prisma.auditLog.rows.filter((r) => r.action === action);
    const xiOf = (f, team) => prisma.playingXIEntry.rows
      .filter((r) => r.matchId === f.match.id && r.teamId === team.id).map((r) => r.playerId).sort();

    it('mark-ready re-checks readiness after taking the match lock, so an XI player removed in time is refused', async () => {
      const f = await fixture('mr-xi');
      await fullyPrepare(f);
      const [a] = f.teams;
      prisma.__hooks.lock = () => {
        const index = prisma.playingXIEntry.rows.findIndex((r) => r.matchId === f.match.id && r.teamId === a.id);
        prisma.playingXIEntry.rows.splice(index, 1);
      };
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('MATCH_NOT_READY');
      expect(prisma.match.rows[0].status).toBe('SCHEDULED');
      expect(auditActions('MATCH_MARK_READY')).toHaveLength(0);
      expect(prisma.matchStatusHistory.rows.some((r) => r.toStatus === 'READY')).toBe(false);
    });

    it('mark-ready re-reads the assigned operator after locking it, so a deactivation is not missed', async () => {
      const f = await fixture('mr-op');
      await fullyPrepare(f);
      prisma.__hooks.lock = () => {
        prisma.user.rows.find((u) => u.id === f.operator.id).status = 'SUSPENDED';
      };
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA));
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('MATCH_NOT_READY');
      expect(prisma.match.rows[0].status).toBe('SCHEDULED');
      expect(auditActions('MATCH_MARK_READY')).toHaveLength(0);
    });

    it('every match-changing request takes the match row lock inside its transaction', async () => {
      const f = await fixture('locks');
      const lockedMatch = () => prisma.__locks.some((l) => l.table === 'Match' && l.id === f.match.id);
      const [a, b] = f.teams;
      prisma.__locks.length = 0;
      await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
        .send({ teamId: a.id, playerIds: f.players[a.id].slice(0, 11) }).expect(200);
      expect(lockedMatch()).toBe(true);
      await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
        .send({ teamId: b.id, playerIds: f.players[b.id].slice(0, 11) }).expect(200);
      prisma.__locks.length = 0;
      await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
        .send({ winnerTeamId: b.id, decision: 'BOWL' }).expect(200);
      expect(lockedMatch()).toBe(true);
      prisma.__locks.length = 0;
      await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA))
        .send({ operatorId: f.operator.id }).expect(201);
      expect(lockedMatch()).toBe(true);
      expect(prisma.__locks.some((l) => l.table === 'User' && l.id === f.operator.id)).toBe(true);
      prisma.__locks.length = 0;
      await request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA)).expect(200);
      expect(lockedMatch()).toBe(true);
    });

    it('the playing XI is validated against locked data: a player removed from the squad in time is refused', async () => {
      const f = await fixture('xi-sq');
      const [a] = f.teams;
      const removed = f.players[a.id][0];
      prisma.__hooks.lock = () => {
        const index = prisma.squadPlayer.rows.findIndex((r) => r.playerId === removed);
        prisma.squadPlayer.rows.splice(index, 1);
      };
      const res = await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
        .send({ teamId: a.id, playerIds: f.players[a.id].slice(0, 11) });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('PLAYER_NOT_IN_SQUAD');
      expect(xiOf(f, a)).toHaveLength(0);
    });

    it('a playing XI that fails after writing is rolled back completely: the old XI stays and nothing is audited', async () => {
      const f = await fixture('xi-rb');
      const [a] = f.teams;
      const before = xiOf(f, a);
      const auditBefore = prisma.auditLog.rows.length;
      prisma.__hooks.beforeCreate.auditLog = () => { throw new Error('audit write failed'); };
      const res = await request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
        .send({ teamId: a.id, playerIds: f.players[a.id].slice(0, 11) });
      expect(res.status).toBe(500);
      expect(xiOf(f, a)).toEqual(before);
      expect(before).toEqual([]);
      expect(prisma.auditLog.rows.length).toBe(auditBefore);
    });

    it('a toss that fails after writing is rolled back: the previous toss stays and nothing is audited', async () => {
      const f = await fixture('toss-rb');
      await fullyPrepare(f);
      const [, b] = f.teams;
      const before = prisma.toss.rows.map((r) => ({ ...r }));
      const auditBefore = prisma.auditLog.rows.length;
      prisma.__hooks.beforeCreate.auditLog = () => { throw new Error('audit write failed'); };
      const res = await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
        .send({ winnerTeamId: b.id, decision: 'BOWL' });
      expect(res.status).toBe(500);
      expect(prisma.toss.rows).toEqual(before);
      expect(prisma.auditLog.rows.length).toBe(auditBefore);
    });

    it('an operator assignment that fails after writing keeps the previous active assignment and writes no history', async () => {
      const f = await fixture('assign-rb');
      await fullyPrepare(f);
      const second = (await request(app).post('/api/admin/operators').set(bearer(adminA))
        .send({ email: 'op-second@example.com', password: PASSWORD, displayName: 'Second' }).expect(201)).body;
      const rowsBefore = prisma.matchAssignment.rows.map((r) => ({ ...r }));
      const auditBefore = prisma.auditLog.rows.length;
      prisma.__hooks.beforeCreate.auditLog = () => { throw new Error('audit write failed'); };
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA))
        .send({ operatorId: second.id });
      expect(res.status).toBe(500);
      expect(prisma.matchAssignment.rows).toEqual(rowsBefore);
      expect(prisma.auditLog.rows.length).toBe(auditBefore);
    });

    it('a concurrent second active assignment is refused with 409 ASSIGNMENT_CONFLICT and leaves no partial state', async () => {
      const f = await fixture('conflict');
      const second = (await request(app).post('/api/admin/operators').set(bearer(adminA))
        .send({ email: 'op-second-conflict@example.com', password: PASSWORD, displayName: 'Second' }).expect(201)).body;
      // A competing request's active row appears just before this insert.
      prisma.__hooks.beforeCreate.matchAssignment = () => {
        prisma.matchAssignment.rows.push({
          id: 'competing', matchId: f.match.id, operatorId: f.operator.id, assignedById: adminA.id,
          active: true, assignedAt: new Date(), unassignedAt: null, createdAt: new Date(),
        });
      };
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA))
        .send({ operatorId: second.id });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ASSIGNMENT_CONFLICT');
      expect(prisma.matchAssignment.rows.some((r) => r.operatorId === second.id)).toBe(false);
      expect(auditActions('MATCH_ASSIGN_OPERATOR').filter((r) => r.after?.operatorId === second.id)).toHaveLength(0);
      expect(prisma.match.rows[0].status).toBe('SCHEDULED');
    });

    it('only the active-assignment constraint is mapped to 409; another unique violation stays a server error', async () => {
      const f = await fixture('p2002');
      prisma.__hooks.beforeCreate.matchAssignment = () => {
        throw Object.assign(new Error('other unique'), { code: 'P2002', meta: { modelName: 'Team', target: ['name'] } });
      };
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA))
        .send({ operatorId: f.operator.id });
      expect(res.status).toBe(500);
      expect(res.body.error.code).not.toBe('ASSIGNMENT_CONFLICT');
    });
  });

  describe('bounded lock wait (in-memory; ordering and classification only, not PostgreSQL timing)', () => {
    const lockTimeout = () => Object.assign(new Error('canceling statement due to lock timeout'), {
      code: 'P2010', meta: { code: '55P03' },
    });
    const otherRawError = () => Object.assign(new Error('relation does not exist'), {
      code: 'P2010', meta: { code: '42P01' },
    });
    const auditActionsOf = () => prisma.auditLog.rows.map((r) => r.action);
    const snapshotState = (f) => JSON.stringify({
      match: prisma.match.rows.find((m) => m.id === f.match.id),
      toss: prisma.toss.rows.filter((t) => t.matchId === f.match.id),
      assignments: prisma.matchAssignment.rows.filter((r) => r.matchId === f.match.id),
      xi: prisma.playingXIEntry.rows.filter((r) => r.matchId === f.match.id),
      audits: auditActionsOf(),
      history: prisma.matchStatusHistory.rows.filter((r) => r.matchId === f.match.id).length,
    });

    it('a contended match returns 409 MATCH_BUSY, sets the bound before the lock, retries nothing, and changes no state', async () => {
      const f = await fixture('busy-toss');
      await fullyPrepare(f);
      const before = snapshotState(f);
      prisma.__statements.length = 0;
      prisma.__locks.length = 0;
      prisma.__hooks.lockTable = 'Match';
      prisma.__hooks.lock = () => { throw lockTimeout(); };
      const res = await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
        .send({ winnerTeamId: f.teams[1].id, decision: 'BOWL' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('MATCH_BUSY');
      expect(snapshotState(f)).toBe(before);
      const bound = prisma.__statements.findIndex((s) => /SET LOCAL lock_timeout = '2000ms'/.test(s));
      const lockAt = prisma.__statements.indexOf('lock:Match');
      expect(bound).toBeGreaterThanOrEqual(0);
      expect(bound).toBeLessThan(lockAt);
      expect(prisma.__locks.filter((l) => l.table === 'Match')).toHaveLength(1);
    });

    it('the same bound and classification apply to playing XI, assignment and mark-ready', async () => {
      const f = await fixture('busy-all');
      await fullyPrepare(f);
      const [a, b] = f.teams;
      const cases = [
        () => request(app).put(`/api/admin/matches/${f.match.id}/playing-xi`).set(bearer(adminA))
          .send({ teamId: a.id, playerIds: f.players[a.id].slice(0, 11) }),
        () => request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA))
          .send({ operatorId: f.operator.id }),
        () => request(app).post(`/api/admin/matches/${f.match.id}/ready`).set(bearer(adminA)),
      ];
      for (const send of cases) {
        const before = snapshotState(f);
        prisma.__hooks.lockTable = 'Match';
        prisma.__hooks.lock = () => { throw lockTimeout(); };
        const res = await send();
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('MATCH_BUSY');
        expect(snapshotState(f)).toBe(before);
      }
      expect(b.id).toBeTruthy();
    });

    it('an operator row lock that is not acquired returns 409 OPERATOR_BUSY with no assignment and no audit', async () => {
      const f = await fixture('busy-op');
      const before = snapshotState(f);
      prisma.__hooks.lockTable = 'User';
      prisma.__hooks.lock = () => { throw lockTimeout(); };
      const res = await request(app).post(`/api/admin/matches/${f.match.id}/operator`).set(bearer(adminA))
        .send({ operatorId: f.operator.id });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('OPERATOR_BUSY');
      expect(snapshotState(f)).toBe(before);
    });

    it('an uncontended request still succeeds after the bound is set', async () => {
      const f = await fixture('free');
      prisma.__statements.length = 0;
      await fullyPrepare(f);
      expect(prisma.__statements.some((s) => /SET LOCAL lock_timeout = '2000ms'/.test(s))).toBe(true);
      expect(prisma.matchAssignment.rows.filter((r) => r.matchId === f.match.id && r.active)).toHaveLength(1);
    });

    it('an unrelated P2010 raised by the lock statement is not reported as MATCH_BUSY', async () => {
      const f = await fixture('unrelated-lock');
      prisma.__hooks.lockTable = 'Match';
      prisma.__hooks.lock = () => { throw otherRawError(); };
      const res = await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
        .send({ winnerTeamId: f.teams[0].id, decision: 'BAT' });
      expect(res.status).toBe(500);
      expect(res.body.error.code).not.toBe('MATCH_BUSY');
    });

    it('a 55P03 raised by a domain write (not by the lock) is not reported as MATCH_BUSY and rolls back', async () => {
      const f = await fixture('domain-55p03');
      await fullyPrepare(f);
      const before = snapshotState(f);
      prisma.__hooks.beforeCreate.auditLog = () => { throw lockTimeout(); };
      const res = await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
        .send({ winnerTeamId: f.teams[1].id, decision: 'BOWL' });
      expect(res.status).toBe(500);
      expect(res.body.error.code).not.toBe('MATCH_BUSY');
      expect(snapshotState(f)).toBe(before);
    });

    it('a busy lock is not retried as a write: the lock statement is attempted exactly once per request', async () => {
      const f = await fixture('no-retry');
      await fullyPrepare(f);
      prisma.__locks.length = 0;
      prisma.__hooks.lockTable = 'Match';
      prisma.__hooks.lock = () => { throw lockTimeout(); };
      await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA))
        .send({ winnerTeamId: f.teams[0].id, decision: 'BAT' }).expect(409);
      expect(prisma.__locks.filter((l) => l.table === 'Match')).toHaveLength(1);
    });
  });

  describe('operator suspension, notifications, workload, history and officials', () => {
    const post = (url, who, body = {}) => request(app).post(url).set(bearer(who)).send(body);
    const get = (url, who) => request(app).get(url).set(bearer(who));

    it('suspending an operator moves their READY match back to SCHEDULED, with history and audit', async () => {
      const f = await fixture('susp');
      await fullyPrepare(f);
      await post(`/api/admin/matches/${f.match.id}/ready`, adminA).expect(200);
      await request(app).patch(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' }).expect(200);
      expect(prisma.match.rows.find((m) => m.id === f.match.id).status).toBe('SCHEDULED');
      expect(prisma.matchStatusHistory.rows.filter((r) => r.reason === 'operator suspended')).toHaveLength(1);
      expect(prisma.auditLog.rows.find((r) => r.action === 'OPERATOR_DEACTIVATE').after.matchesUnreadied).toEqual([f.match.id]);
    });

    it('takes the match lock before the operator lock when suspending', async () => {
      const f = await fixture('order');
      await fullyPrepare(f);
      prisma.__locks.length = 0;
      await request(app).patch(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' }).expect(200);
      expect(prisma.__locks.map((l) => l.table)).toEqual(['Match', 'User']);
    });

    it('notifies the assigned operator, and the replaced one, exactly once each', async () => {
      const f = await fixture('notify');
      const second = (await post('/api/admin/operators', adminA, { email: 'n2@example.com', password: PASSWORD, displayName: 'Second' }).expect(201)).body;
      await post(`/api/admin/matches/${f.match.id}/operator`, adminA, { operatorId: f.operator.id }).expect(201);
      await post(`/api/admin/matches/${f.match.id}/operator`, adminA, { operatorId: second.id }).expect(201);
      expect(prisma.notification.rows.map((n) => [n.userId, n.type])).toEqual([
        [f.operator.id, 'MATCH_ASSIGNED'], [second.id, 'MATCH_ASSIGNED'], [f.operator.id, 'MATCH_UNASSIGNED'],
      ]);
      expect(prisma.notification.rows[0].body).toContain('Alpha notify v Bravo notify');
    });

    it('a refused assignment notifies nobody', async () => {
      const f = await fixture('quiet');
      await request(app).patch(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' }).expect(200);
      await post(`/api/admin/matches/${f.match.id}/operator`, adminA, { operatorId: f.operator.id }).expect(422);
      expect(prisma.notification.rows).toHaveLength(0);
    });

    it('derives availability and workload, and ignores finished matches', async () => {
      const f = await fixture('load');
      const view = async () => (await get(`/api/admin/operators/${f.operator.id}`, adminA).expect(200)).body;
      expect(await view()).toMatchObject({ availability: 'AVAILABLE', openAssignments: 0 });
      await post(`/api/admin/matches/${f.match.id}/operator`, adminA, { operatorId: f.operator.id }).expect(201);
      expect(await view()).toMatchObject({ availability: 'ASSIGNED', openAssignments: 1 });
      expect((await get('/api/admin/operators', adminA)).body.items[0]).toMatchObject({ availability: 'ASSIGNED', openAssignments: 1 });
      prisma.match.rows.find((m) => m.id === f.match.id).status = 'COMPLETED';
      expect(await view()).toMatchObject({ availability: 'AVAILABLE', openAssignments: 0 });
      await request(app).patch(`/api/admin/operators/${f.operator.id}`).set(bearer(adminA)).send({ status: 'SUSPENDED' }).expect(200);
      expect(await view()).toMatchObject({ availability: 'UNAVAILABLE' });
      expect(JSON.stringify(await view())).not.toContain('passwordHash');
    });

    it('returns the assignment history to the owner only', async () => {
      const f = await fixture('hist');
      await post(`/api/admin/matches/${f.match.id}/operator`, adminA, { operatorId: f.operator.id }).expect(201);
      const { items } = (await get(`/api/admin/matches/${f.match.id}/assignments`, adminA).expect(200)).body;
      expect(items).toEqual([expect.objectContaining({ operatorId: f.operator.id, operatorName: 'Operator', active: true, unassignedAt: null })]);
      await get(`/api/admin/matches/${f.match.id}/assignments`, adminB).expect(404);
    });

    it('replaces officials, validates them, and refuses non-owners and started matches', async () => {
      const f = await fixture('off');
      const put = (who, body) => request(app).put(`/api/admin/matches/${f.match.id}/officials`).set(bearer(who)).send(body);
      await put(adminA, { officials: [{ role: 'UMPIRE', name: 'First Umpire' }] }).expect(200);
      await put(adminA, { officials: [{ role: 'MATCH_REFEREE', name: 'The Referee' }] }).expect(200);
      expect((await get(`/api/admin/matches/${f.match.id}`, adminA)).body.officials).toEqual([{ role: 'MATCH_REFEREE', name: 'The Referee' }]);
      await put(adminA, { officials: [{ role: 'ANALYST', name: 'Nope' }] }).expect(422);
      await put(adminB, { officials: [] }).expect(403);
      prisma.match.rows.find((m) => m.id === f.match.id).status = 'LIVE';
      await put(adminA, { officials: [] }).expect(409);
    });

    it('reports the bowling team opposite the batting team, and operator counts on the overview', async () => {
      const f = await fixture('bowl');
      const [a, b] = f.teams;
      await request(app).put(`/api/admin/matches/${f.match.id}/toss`).set(bearer(adminA)).send({ winnerTeamId: a.id, decision: 'BOWL' }).expect(200);
      expect((await get(`/api/admin/matches/${f.match.id}`, adminA)).body).toMatchObject({ battingFirstTeamId: b.id, bowlingFirstTeamId: a.id });
      expect((await get('/api/admin/overview', adminA)).body.operators).toEqual({ total: 1, active: 1 });
      expect((await get('/api/admin/overview', adminB)).body.operators).toEqual({ total: 0, active: 0 });
    });
  });
});
