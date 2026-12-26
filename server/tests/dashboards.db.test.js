import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createPasswordService } from '../src/security/password.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { createRetryLogger } from './helpers/retryLogger.js';

// Phase 10 dashboard APIs over HTTP against real PostgreSQL. Runs ONLY with TEST_DATABASE_URL set.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
const describeDb = testUrl ? (name, fn) => describe(name, fn, 60_000) : describe.skip;

describeDb('Phase 10 dashboards against PostgreSQL', () => {
  const PASSWORD = 'correct-horse-battery';
  const tag = `p10${Date.now()}`;
  const who = {};
  const data = {};
  let db;
  let app;
  const call = async (person, method, path, body) => {
    const req = request(app)[method](`/api${path}`);
    if (person) req.set('Authorization', `Bearer ${person.token}`);
    return body === undefined ? req : req.send(body);
  };
  const ok = async (...args) => { const res = await call(...args); expect(res.status, `${args[2]} ${JSON.stringify(res.body)}`).toBe(200); return res.body; };

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    app = createApp({ config: loadEnv({ NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET, BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000' }), logger: createRetryLogger(), prisma: db });
    const passwordHash = await createPasswordService({ rounds: 10 }).hash(PASSWORD);
    for (const [name, role] of [['SUPER_ADMIN', 'SUPER_ADMIN'], ['ADMIN', 'ADMIN'], ['ADMIN2', 'ADMIN'], ['SCORING_OPERATOR', 'SCORING_OPERATOR'], ['USER', 'USER'], ['USER2', 'USER']]) {
      const user = await db.user.create({ data: { email: `${name.toLowerCase()}-${tag}@test.local`, passwordHash, displayName: `${name} ${tag}`, role } });
      const res = await request(app).post('/api/auth/login').send({ email: user.email, password: PASSWORD }).expect(200);
      who[name] = { id: user.id, token: res.body.accessToken };
    }
    data.teams = await Promise.all([['Alpha', 'AAA'], ['Bravo', 'BBB']].map(([n, countryCode]) => db.team.create({ data: { name: `${n} ${tag}`, countryCode } })));
    data.player = await db.player.create({ data: { fullName: `Star ${tag}`, role: 'BATTER', teamId: data.teams[0].id } });
    const createdById = who.ADMIN.id;
    data.cup = await db.tournament.create({ data: { name: `Cup ${tag}`, format: 'T20I', status: 'ACTIVE', startDate: new Date(), endDate: new Date(), createdById, teams: { create: data.teams.map((t) => ({ teamId: t.id })) } } });
    await db.squad.create({ data: { tournamentId: data.cup.id, teamId: data.teams[0].id, players: { create: { playerId: data.player.id } } } });
    data.venue = await db.venue.create({ data: { name: `Ground ${tag}`, city: 'City', country: 'Land' } });
    data.match = await db.match.create({ data: { tournamentId: data.cup.id, format: 'T20I', teamAId: data.teams[0].id, teamBId: data.teams[1].id, venueId: data.venue.id, scheduledStart: new Date(), createdById, assignments: { create: { operatorId: who.SCORING_OPERATOR.id, assignedById: createdById } } } });
    for (const [person, n] of [['USER', 3], ['USER2', 1]]) await db.notification.createMany({ data: Array.from({ length: n }, (_, i) => ({ userId: who[person].id, type: 'TEST', title: `Note ${i}`, body: 'Text', dedupeKey: `${i}-${tag}` })) });
  });
  afterAll(() => closeTestDb());

  // One read from every protected area, and the single role it belongs to.
  const AREAS = [
    ['SUPER_ADMIN', ['/super-admin/overview', '/super-admin/users', '/super-admin/audit-logs', '/super-admin/configuration', '/super-admin-views/matches', '/super-admin-views/tournaments', '/super-admin-views/roles']],
    ['ADMIN', ['/admin/overview', '/admin/operators', '/admin-views/matches', '/admin-views/tournaments', '/admin-views/players', '/admin-views/teams', '/admin-views/venues']],
    ['SCORING_OPERATOR', ['/scoring/matches']],
    ['USER', ['/user/favorites', '/user/feed', '/user/preferences', '/user/history']],
  ];
  it.each(AREAS)('only %s can use its own area', async (owner, paths) => {
    for (const path of paths) {
      expect((await call(null, 'get', path)).status, `signed out ${path}`).toBe(401);
      for (const role of ['SUPER_ADMIN', 'ADMIN', 'SCORING_OPERATOR', 'USER']) expect((await call(who[role], 'get', path)).status, `${role} ${path}`).toBe(role === owner ? 200 : 403);
    }
  });

  it('actions of one role are refused for every other role, and change nothing', async () => {
    const actions = [
      ['SUPER_ADMIN', 'post', '/super-admin/admins', { email: `new-${tag}@test.local`, password: PASSWORD, displayName: 'New' }],
      ['SUPER_ADMIN', 'patch', `/super-admin/users/${who.USER2.id}`, { status: 'SUSPENDED' }],
      ['ADMIN', 'post', '/admin/teams', { name: `Sneaky ${tag}`, countryCode: 'SNK' }],
      ['ADMIN', 'post', `/admin/matches/${data.match.id}/ready`, {}],
      ['SCORING_OPERATOR', 'post', `/scoring/matches/${data.match.id}/end-early`, { expectedVersion: 0, reason: 'Rain' }],
      ['USER', 'post', '/user/favorites', { targetType: 'TEAM', targetId: data.teams[0].id }],
    ];
    for (const [owner, method, path, body] of actions) {
      for (const role of ['SUPER_ADMIN', 'ADMIN', 'SCORING_OPERATOR', 'USER'].filter((r) => r !== owner)) expect((await call(who[role], method, path, body)).status, `${role} ${path}`).toBe(403);
    }
    expect(await db.user.count({ where: { email: `new-${tag}@test.local` } })).toBe(0);
    expect(await db.team.count({ where: { name: `Sneaky ${tag}` } })).toBe(0);
    expect((await db.user.findUnique({ where: { id: who.USER2.id } })).status).toBe('ACTIVE');
    expect(await db.favorite.count({ where: { teamId: data.teams[0].id } })).toBe(0);
  });

  it('Admin lists carry names and belong to that Admin only', async () => {
    const matches = await ok(who.ADMIN, 'get', '/admin-views/matches?status=SCHEDULED');
    expect(matches.items).toMatchObject([{ id: data.match.id, teamA: { name: data.teams[0].name }, operator: { displayName: `SCORING_OPERATOR ${tag}` } }]);
    const tournament = await ok(who.ADMIN, 'get', `/admin-views/tournaments/${data.cup.id}`);
    expect(tournament.teams).toMatchObject([{ name: data.teams[0].name, squad: [{ fullName: data.player.fullName }] }, { squadId: null, squad: [] }]);
    expect((await ok(who.ADMIN, 'get', `/admin-views/tournaments/${data.cup.id}/analytics`)).totals).toEqual({ matches: 1, finished: 0, runs: 0, wickets: 0 });
    expect((await ok(who.ADMIN, 'get', `/admin-views/players?search=star&teamId=${data.teams[0].id}`)).items).toHaveLength(1);
    expect((await ok(who.ADMIN2, 'get', '/admin-views/matches')).total + (await ok(who.ADMIN2, 'get', '/admin-views/tournaments')).total).toBe(0);
    for (const path of [`/admin-views/tournaments/${data.cup.id}`, `/admin-views/tournaments/${data.cup.id}/analytics`]) expect((await call(who.ADMIN2, 'get', path)).status).toBe(404);
  });

  it('Super Admin sees every match, finds accounts and gets the fixed roles, never credentials', async () => {
    expect((await ok(who.SUPER_ADMIN, 'get', `/super-admin-views/matches?tournamentId=${data.cup.id}`)).items).toMatchObject([{ createdBy: { displayName: `ADMIN ${tag}` } }]);
    const found = await ok(who.SUPER_ADMIN, 'get', `/super-admin/users?search=${encodeURIComponent(`user2 ${tag}`.toUpperCase())}`);
    expect(found.items.map((u) => u.id)).toEqual([who.USER2.id]);
    expect(JSON.stringify(found)).not.toContain('passwordHash');
    expect((await ok(who.SUPER_ADMIN, 'get', '/super-admin-views/roles')).items.map((r) => r.role)).toEqual(['SUPER_ADMIN', 'ADMIN', 'SCORING_OPERATOR', 'USER']);
  });

  it('favorites: a second follow is rejected, see those matches, and never touch another person\'s', async () => {
    const input = { targetType: 'PLAYER', targetId: data.player.id };
    const both = await Promise.all([1, 2].map(() => call(who.USER, 'post', '/user/favorites', input)));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await call(who.USER, 'post', '/user/favorites', input)).body.error.code).toBe('ALREADY_FOLLOWING');
    const { id } = both.find((r) => r.status === 200).body;
    expect((await ok(who.USER, 'get', '/user/favorites')).items).toMatchObject([{ targetType: 'PLAYER', target: { fullName: data.player.fullName } }]);
    expect((await ok(who.USER, 'get', '/user/feed')).upcoming.map((m) => m.id)).toEqual([data.match.id]);
    expect((await ok(who.USER2, 'get', '/user/feed')).upcoming).toEqual([]);
    expect((await call(who.USER2, 'delete', `/user/favorites/${id}`)).status).toBe(404);
    expect((await call(who.USER, 'post', '/user/favorites', { targetType: 'TEAM', targetId: 'none' })).status).toBe(404);
    await ok(who.USER, 'delete', `/user/favorites/${id}`);
    expect((await ok(who.USER, 'get', '/user/favorites')).items).toEqual([]);
  });

  it('match history: one entry per match, private, and cleared by its owner only', async () => {
    const open = (person, matchId = data.match.id) => call(person, 'post', '/user/history', { matchId });
    await Promise.all([open(who.USER), open(who.USER), open(who.USER2)]);
    const [first] = (await ok(who.USER, 'get', '/user/history')).items;
    expect((await open(who.USER, 'none')).status).toBe(404);
    await open(who.USER);
    const again = await ok(who.USER, 'get', '/user/history');
    expect(again).toMatchObject({ total: 1, items: [{ match: { id: data.match.id, group: 'upcoming' } }] });
    expect(again.items[0].watchedAt > first.watchedAt).toBe(true);
    expect(await ok(who.USER, 'delete', `/user/history/${data.match.id}`)).toEqual({ removed: 1 });
    expect(await ok(who.USER, 'delete', '/user/history')).toEqual({ removed: 0 });
    expect((await ok(who.USER2, 'get', '/user/history')).total).toBe(1);
  });

  it('notifications, preferences and profile are personal', async () => {
    const mine = await ok(who.USER, 'get', '/me/notifications?pageSize=2');
    expect(mine).toMatchObject({ total: 3, unread: 3, totalPages: 2 });
    expect((await call(who.USER2, 'post', `/me/notifications/${mine.items[0].id}/read`)).status).toBe(404);
    expect(await ok(who.USER, 'post', `/me/notifications/${mine.items[0].id}/read`)).toEqual({ marked: 1 });
    expect((await ok(who.USER, 'get', '/me/notifications?unread=true')).total).toBe(2);
    expect(await ok(who.USER, 'post', '/me/notifications/read-all')).toEqual({ marked: 2 });
    expect((await ok(who.USER2, 'get', '/me/notifications')).unread).toBe(1);

    const saved = { matchStart: false, matchResult: true, favoriteTeam: true, favoritePlayer: false, liveRelevant: true };
    expect((await ok(who.USER, 'get', '/user/preferences')).matchStart).toBe(true);
    await ok(who.USER, 'put', '/user/preferences', saved);
    expect(await ok(who.USER, 'get', '/user/preferences')).toEqual(saved);

    for (const body of [{ displayName: 'New Name', role: 'ADMIN' }, { displayName: 'x' }]) expect((await call(who.USER, 'patch', '/me/profile', body)).status).toBe(422);
    expect(await ok(who.USER, 'patch', '/me/profile', { displayName: 'New Name' })).toMatchObject({ id: who.USER.id, displayName: 'New Name', role: 'USER' });
    expect(await db.auditLog.findFirst({ where: { action: 'PROFILE_UPDATE', actorId: who.USER.id } })).toMatchObject({ before: { displayName: `USER ${tag}` }, after: { displayName: 'New Name' } });
  });
});
