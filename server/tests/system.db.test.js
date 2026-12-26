import { readFileSync } from 'node:fs';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPasswordService } from '../src/security/password.js';
import { PASSWORD, createDatabaseProxy, createScorer, eventually, prepareMatch, startApi } from './helpers/liveApi.js';
import { createMiniRedis } from './helpers/miniRedis.js';
import { BOWLED, WIDE } from './helpers/scoring.js';
import { closeTestDb, getTestDb } from './helpers/testDb.js';

// Phase 14: the whole application as one system. Everything goes through HTTP and WebSocket, the way the website does it;
// the database is read directly only to check what was stored. Runs ONLY with TEST_DATABASE_URL set.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
const describeDb = testUrl ? (name, fn) => describe(name, fn, 120_000) : describe.skip;
const isLocal = testUrl && ['127.0.0.1', 'localhost'].includes(new URL(testUrl).hostname);

const FOUR = { batterRuns: 4, isBoundary: true };
const SIX = { batterRuns: 6, isBoundary: true };
const ONE = { batterRuns: 1 };

describeDb('Phase 14 whole system', () => {
  const tag = `p14${Date.now()}`;
  const redis = createMiniRedis();
  let db;
  let api;
  let superAdmin;
  let n = 0;

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await redis.start();
    await db.outboxEvent.updateMany({ where: { publishedAt: null }, data: { publishedAt: new Date() } });
    api = await startApi({ prisma: db, redisUrl: redis.url() });
    await db.user.create({ data: { email: `super-${tag}@test.local`, passwordHash: await createPasswordService({ rounds: 10 }).hash(PASSWORD), displayName: 'Super', role: 'SUPER_ADMIN' } });
    superAdmin = await api.login(`super-${tag}@test.local`);
  }, 60_000);
  afterAll(async () => { await api?.stop(); await redis.stop(); await closeTestDb(); });

  const prepare = () => prepareMatch(api, { superAdmin, label: `${n += 1} ${tag}`.replace(' ', '-') });
  async function newUser() {
    const email = `user-${n += 1}-${tag}@test.local`;
    await api.ok(null, 'POST', '/auth/register', { email, password: PASSWORD, displayName: 'Fan' });
    return api.login(email);
  }
  const publicMatch = (id, via = api) => via.ok(null, 'GET', `/public/matches/${id}`);

  it('the complete journey: from a new Admin to a final result everyone sees, with a second match alongside', async () => {
    const [match, other] = [await prepare(), await prepare()];
    const [first, second] = [await newUser(), await newUser()];
    await api.ok(first, 'POST', '/user/favorites', { targetType: 'TEAM', targetId: match.teams[1].id });

    // The operator finds the match and checks it is ready.
    expect((await api.ok(match.operator, 'GET', '/scoring/matches')).items.map((x) => x.id)).toEqual([match.id]);
    expect(await api.ok(match.operator, 'GET', `/scoring/matches/${match.id}/readiness`)).toMatchObject({ ready: true });

    // Two users, a visitor, the Admin, the Super Admin and the operator watch. A third user watches the other match.
    const watching = await Promise.all([first, second, null, match.admin, superAdmin, match.operator].map((who) => api.watch(who, match.id)));
    const [away] = watching;
    const elsewhere = await api.watch(second, other.id);
    const scorer = createScorer(api, match);
    const otherScorer = createScorer(api, other);
    await scorer.start(1);
    await otherScorer.start(1);

    // Both matches are scored at the same moment.
    await Promise.all([(async () => { for (const e of [FOUR, SIX, ONE]) await scorer.ball(e); })(), (async () => { for (const e of [SIX, SIX]) await otherScorer.ball(e); })()]);
    await Promise.all(watching.map((v) => v.reached(scorer.version)));
    const row = await db.outboxEvent.findFirst({ where: { matchId: match.id, sequence: scorer.version } });
    expect(row.publishedAt).not.toBeNull();
    expect(redis.entries('krikbuzz:test:match-events').filter(([, f]) => JSON.parse(f[1]).eventId === row.id)).toHaveLength(1);

    // One user loses the connection, misses ten balls, and gets every one of them on return.
    await away.drop();
    for (const e of [WIDE, {}, BOWLED, ...Array(9).fill(BOWLED)]) await scorer.ball(e);
    expect(away.sequence).toBeLessThan(scorer.version);
    await away.reconnect();
    await Promise.all(watching.map((v) => v.reached(scorer.version)));

    // First innings, worked out by hand: 4 + 6 + 1 + a wide = 12 all out in 14 legal balls.
    // The opener makes 11 from 4 balls. The first bowler takes 4 for 12 in 8 balls, the second 6 for 0 in a maiden.
    const [innings] = (await publicMatch(match.id)).innings;
    const [a, b] = match.teams.map((t) => t.players);
    expect(innings).toMatchObject({ total: 12, wickets: 10, overs: '2.2', extras: { wides: 1 } });
    expect(innings.batters.find((x) => x.playerId === a[0])).toMatchObject({ runs: 11, balls: 4, fours: 1, sixes: 1, strikeRate: 275 });
    expect(b.slice(0, 2).map((id) => innings.bowlers.find((x) => x.playerId === id))).toMatchObject([{ overs: '1.2', runsConceded: 12, wickets: 4, maidens: 0 }, { overs: '1.0', runsConceded: 0, wickets: 6, maidens: 1 }]);
    expect(innings.commentary).toHaveLength(15);
    expect(innings.commentary.at(-2).text).toMatch(/^Bravo 1 .* to Alpha 1 .*: SIX$/);
    expect((await api.ok(superAdmin, 'GET', '/super-admin-views/matches?status=LIVE&pageSize=100')).items.find((x) => x.id === match.id).innings[0].scorecard).toMatchObject({ totalRuns: 12, wickets: 10 });

    await scorer.endInnings();
    expect((await scorer.start(2)).innings.target).toBe(13);
    for (const e of [SIX, SIX, ONE]) await scorer.ball(e);
    await scorer.endMatch();
    await Promise.all(watching.map((v) => v.reached(scorer.version)));

    // The same final result everywhere, and nobody was sent an event twice, out of order, or from the other match.
    const summary = `${match.teams[1].name} won by 10 wickets`;
    expect(await publicMatch(match.id)).toMatchObject({ status: 'COMPLETED', resultSummary: summary, innings: [{ total: 12 }, { total: 13, wickets: 0, overs: '0.3' }] });
    for (const v of watching) {
      expect(v.state).toMatchObject({ status: 'COMPLETED', result: { winnerTeamId: match.teams[1].id }, innings: [{ total: 12, wickets: 10 }, { total: 13, wickets: 0 }] });
      expect(v.events.map((e) => e.sequence)).toEqual(Array.from({ length: scorer.version }, (_, i) => i + 1));
      expect(new Set(v.events.map((e) => e.matchId))).toEqual(new Set([match.id]));
    }
    expect(new Set(elsewhere.events.map((e) => e.matchId))).toEqual(new Set([other.id]));
    expect(await publicMatch(other.id)).toMatchObject({ status: 'LIVE', innings: [{ total: 12, wickets: 0, overs: '0.2' }] });
    expect((await api.ok(match.admin, 'GET', '/admin-views/matches')).items).toMatchObject([{ id: match.id, status: 'COMPLETED', resultSummary: summary }]);
    expect((await api.ok(null, 'GET', `/public/tournaments/${match.cup.id}/points-table`)).rows.map((r) => [r.team.id, r.points])).toEqual([[match.teams[1].id, 2], [match.teams[0].id, 0]]);

    // The fan of the winning team heard the start and the result once each. The other user follows nobody.
    const news = async (who) => (await api.ok(who, 'GET', '/me/notifications')).items.filter((x) => x.matchId === match.id).length;
    await eventually(async () => await news(first) === 2, 'both notifications');
    expect(await news(second)).toBe(0);

    // Every step of the journey left its audit record, in order.
    const actions = (await db.auditLog.findMany({ where: { targetId: match.id, result: 'SUCCESS' }, orderBy: { createdAt: 'asc' } })).map((x) => x.action);
    for (const action of ['MATCH_CREATE', 'MATCH_ASSIGN_OPERATOR', 'MATCH_COMPLETE']) expect(actions.filter((x) => x === action), action).toHaveLength(1);
    expect(actions.indexOf('MATCH_CREATE')).toBeLessThan(actions.indexOf('MATCH_COMPLETE'));
    for (const v of [...watching, elsewhere]) v.ws.terminate();
  });

  it('operators and Admins of two matches cannot see or touch each other\'s, and a user cannot act for anyone', async () => {
    const [mine, theirs] = [await prepare(), await prepare()];
    const scorer = createScorer(api, theirs);
    await scorer.start(1);
    const { inningsId } = scorer.innings;
    const command = scorer.command(FOUR);
    const before = await publicMatch(theirs.id);
    const at = `/scoring/matches/${theirs.id}`;
    for (const [who, method, path, body] of [
      [mine.operator, 'GET', at], [mine.operator, 'GET', `${at}/innings/${inningsId}/history`], [mine.operator, 'POST', `${at}/innings/${inningsId}/deliveries`, command],
      // The other match's innings through the operator's own match.
      [mine.operator, 'POST', `/scoring/matches/${mine.id}/innings/${inningsId}/deliveries`, command],
      [mine.operator, 'POST', `${at}/end-early`, { expectedVersion: scorer.version, reason: 'Not mine' }],
      [mine.admin, 'GET', `/admin/matches/${theirs.id}`], [mine.admin, 'PUT', `/admin/matches/${theirs.id}/toss`, { winnerTeamId: theirs.teams[0].id, decision: 'BOWL' }],
      [mine.admin, 'GET', `/admin/tournaments/${theirs.cup.id}`], [mine.admin, 'PATCH', `/admin/operators/${theirs.operator.id}`, { status: 'SUSPENDED' }],
      [mine.admin, 'POST', `${at}/innings/${inningsId}/deliveries`, command], [superAdmin, 'POST', `${at}/innings/${inningsId}/deliveries`, command],
    ]) {
      const res = await api.call(who, method, path, body);
      expect([403, 404, 409], `${method} ${path} gave ${res.status}`).toContain(res.status);
    }
    expect(await publicMatch(theirs.id)).toEqual(before);
    expect((await api.watch(mine.operator, theirs.id)).error).toBe('FORBIDDEN');
    expect((await api.watch(mine.admin, theirs.id)).error).toBe('FORBIDDEN');
  });

  it('the same ball sent five times counts once, and five different balls at once count one', async () => {
    const match = await prepare();
    const scorer = createScorer(api, match);
    await scorer.start(1);
    const same = scorer.command(FOUR);
    const repeats = await Promise.all(Array.from({ length: 5 }, () => scorer.send(same)));
    // A repeat may find the match locked for a moment and be told to try again, but it never scores twice.
    expect(repeats.filter((r) => r.status === 201)).toHaveLength(1);
    expect(repeats.every((r) => [200, 201, 409].includes(r.status))).toBe(true);
    scorer.accept(same, repeats.find((r) => r.status === 201).body);
    const rivals = await Promise.all(Array.from({ length: 5 }, () => scorer.send(scorer.command(SIX))));
    expect(rivals.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
    expect(await publicMatch(match.id)).toMatchObject({ innings: [{ total: 10, overs: '0.2' }] });
  });

  it('a suspended operator is stopped at once, on the next request and on the live connection', async () => {
    const match = await prepare();
    const scorer = createScorer(api, match);
    await scorer.start(1);
    await scorer.ball(FOUR);
    const viewer = await api.watch(match.operator, match.id);
    await api.ok(match.admin, 'PATCH', `/admin/operators/${match.operator.id}`, { status: 'SUSPENDED' });
    expect((await scorer.send(scorer.command(FOUR))).status).toBe(401);
    expect((await api.call(null, 'POST', '/auth/login', { email: match.operator.email, password: PASSWORD })).status).toBeGreaterThanOrEqual(400);
    await api.realtime.sockets.heartbeat();
    await eventually(() => viewer.closed, 'the live connection to end');
    expect(await publicMatch(match.id)).toMatchObject({ innings: [{ total: 4 }] });
  });

  it('impossible steps are refused and change nothing', async () => {
    const match = await prepare();
    const scorer = createScorer(api, match);
    const path = `/scoring/matches/${match.id}`;
    const refuse = async (method, at, body, status = 409, who = match.operator) => { const res = await api.call(who, method, at, body); expect(res.status, `${at} ${JSON.stringify(res.body)}`).toBe(status); };
    await refuse('POST', `${path}/complete`, { expectedVersion: 0 });
    await scorer.start(1);
    const { delivery } = await scorer.ball(FOUR);
    const at = `${path}/innings/${scorer.innings.inningsId}`;
    const fix = (corrections, version = scorer.innings.version) => ({ idempotencyKey: `fix-${tag}-${n += 1}`, expectedVersion: version, reason: 'Mistake', corrections });
    await refuse('POST', `${path}/complete`, { expectedVersion: scorer.version });
    await refuse('POST', `${at}/complete`, { expectedVersion: scorer.innings.version });
    await refuse('PUT', `/admin/matches/${match.id}/toss`, { winnerTeamId: match.teams[1].id, decision: 'BAT' }, 409, match.admin);
    await refuse('POST', `${at}/corrections`, fix([{ action: 'REVERSE', deliveryId: 'missing' }]), 404);
    await refuse('POST', `${at}/corrections`, fix([{ action: 'REVERSE', deliveryId: delivery.id }], 0));
    await refuse('POST', `${at}/deliveries`, { ...scorer.command(FOUR), total: 500 }, 422);
    expect(await publicMatch(match.id)).toMatchObject({ status: 'LIVE', innings: [{ total: 4, overs: '0.1' }] });
  });

  it('Redis stops and the API restarts during an over: nothing is lost and viewers end on the same score', async () => {
    const match = await prepare();
    const second = await startApi({ prisma: db, redisUrl: redis.url() });
    const scorer = createScorer(second, match);
    const staying = await api.watch(null, match.id);
    await scorer.start(1);
    await scorer.ball(FOUR);
    await redis.stop();
    await scorer.ball(SIX);
    await staying.reached(scorer.version);
    expect((await api.call(null, 'GET', '/health')).status).toBe(503);
    // The process that saved these balls ends before Redis is back, so another one has to publish them.
    await second.stop();
    await redis.start();
    scorer.api = api;
    await scorer.ball(ONE);
    await staying.reached(scorer.version);
    await eventually(async () => (await db.outboxEvent.count({ where: { matchId: match.id, publishedAt: null } })) === 0, 'the outbox to empty');
    expect(staying.events.map((e) => e.sequence)).toEqual([1, 2, 3, 4]);
    expect(await publicMatch(match.id)).toMatchObject({ innings: [{ total: 11 }] });
  });

  // Cutting the connection needs a proxy in front of PostgreSQL, so this runs on a local database only.
  it.skipIf(!isLocal)('the database goes away during an over: clear errors, no half-saved ball, and scoring carries on', async () => {
    const match = await prepare();
    const proxy = await createDatabaseProxy(testUrl);
    const [prisma, latePrisma] = [1, 2].map(() => new PrismaClient({ datasources: { db: { url: `${proxy.url}${proxy.url.includes('?') ? '&' : '?'}connection_limit=5` } } }));
    const cut = await startApi({ prisma });
    let late;
    try {
      const scorer = createScorer(cut, match);
      const viewer = await cut.watch(null, match.id);
      await scorer.start(1);
      await scorer.ball(FOUR);
      await viewer.reached(scorer.version);
      await proxy.down();
      late = await startApi({ prisma: latePrisma });
      const lost = scorer.command(SIX);
      const answers = [];
      for (const ask of [() => scorer.send(lost), () => cut.call(null, 'GET', '/public/home'), () => cut.call(null, 'POST', '/auth/login', { email: 'a@test.local', password: PASSWORD }), () => cut.call(null, 'GET', '/health'),
        // An API process that starts while the database is away.
        () => late.call(null, 'GET', '/public/home'), () => late.call(null, 'POST', '/auth/login', { email: 'a@test.local', password: PASSWORD })]) {
        const at = Date.now();
        const answer = await ask();
        answers.push(answer);
        console.log(`[OUTAGE] ${answer.status} ${answer.body.error?.code ?? ''} ${Date.now() - at} ms`);
      }
      expect(answers.map((r) => r.status)).toEqual([503, 503, 503, 503, 503, 503]);
      expect(JSON.stringify(answers.map((r) => r.body))).not.toMatch(/127\.0\.0\.1|postgres|prisma/i);
      expect((await cut.call(null, 'GET', '/health/live')).status).toBe(200);
      expect(viewer.closed).toBe(false);
      await proxy.up();
      // The operator's screen sends the same ball again with the same key.
      const saved = await eventually(async () => { const res = await scorer.send(lost); return res.status < 300 && res.body; }, 'the database to answer again');
      scorer.accept(lost, saved);
      await scorer.ball(ONE);
      await viewer.reached(scorer.version);
      expect(await publicMatch(match.id)).toMatchObject({ innings: [{ total: 11, overs: '0.3' }] });
    } finally {
      await proxy.up().catch(() => {});
      await cut.stop();
      await late?.stop();
      await prisma.$disconnect();
      await latePrisma.$disconnect();
      await proxy.down();
    }
  });

  it('every private route refuses a visitor and a broken token', async () => {
    const files = { 'adminOps.routes.js': '/admin', 'superAdmin.routes.js': '/super-admin', 'scoring.routes.js': '/scoring', 'ai.routes.js': '/ai' };
    const routes = Object.entries(files).flatMap(([file, prefix]) => [...readFileSync(new URL(`../src/routes/${file}`, import.meta.url), 'utf8').matchAll(/router\.(get|post|put|patch|delete)\('([^']+)'/g)].map(([, method, path]) => [method.toUpperCase(), prefix + path.replace(/:\w+/g, 'x')]));
    for (const area of ['/admin-views/matches', '/super-admin-views/matches', '/super-admin-views/roles', '/me/profile', '/me/notifications', '/user/favorites', '/user/history', '/user/preferences', '/user/feed']) routes.push(['GET', area]);
    expect(routes.length).toBeGreaterThan(60);
    for (const who of [null, { token: 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.' }]) {
      const open = [];
      for (const [method, path] of routes) { const { status } = await api.call(who, method, path); if (status !== 401) open.push(`${method} ${path} ${status}`); }
      expect(open).toEqual([]);
    }
  });

  it('broken and hostile input never causes a server fault or changes what is stored', async () => {
    const user = await newUser();
    const { admin } = await prepare();
    const before = await db.user.count();
    const nasty = ["' OR 1=1 --", '"; DROP TABLE "User"; --', '\u0000', '%', '../../etc/passwd', '<script>alert(1)</script>', '\ud800', 'x'.repeat(60)];
    const faults = [];
    const send = async (who, method, path, body) => { const res = await api.call(who, method, path, body); if (res.status >= 500) faults.push(`${method} ${path.slice(0, 80)} ${JSON.stringify(body)?.slice(0, 80)} ${res.status}`); return res; };
    for (const text of nasty) {
      const q = encodeURIComponent(text.toWellFormed());
      for (const path of [`/public/matches/${q}`, `/public/teams/${q}`, `/public/teams?search=${q}`, `/public/players?search=${q}`]) await send(null, 'GET', path);
      await send(null, 'POST', '/auth/register', { email: `x${text}@test.local`, password: PASSWORD, displayName: text });
      await send(null, 'POST', '/auth/register', { email: `n${n += 1}-${tag}@test.local`, password: `${PASSWORD}${text}`, displayName: 'Fine' });
      await send(null, 'POST', '/auth/login', { email: { contains: text }, password: text });
      await send(null, 'POST', '/auth/login', { email: `user@test.local`, password: text });
      await send(user, 'PATCH', '/me/profile', { displayName: `ab${text}` });
      await send(user, 'POST', '/user/favorites', { targetType: 'TEAM', targetId: text });
      await send(user, 'POST', '/ai/ask', { question: `who ${text}`, matchId: text });
      await send(admin, 'POST', '/admin/venues', { name: `V ${tag} ${text}`, city: text, country: 'Land' });
      await send(admin, 'GET', `/admin-views/players?search=${q}`);
      await send(superAdmin, 'GET', `/super-admin/users?search=${q}`);
      await send(superAdmin, 'GET', `/super-admin/audit-logs?action=${q}`);
      await send(superAdmin, 'PUT', `/super-admin/configuration/test.${tag}`, { value: { note: text } });
    }
    for (const path of ['/public/matches?page=99999999999999999999', '/public/matches?page=9007199254740991', '/public/matches?page=2147483648', '/public/matches?page=-1', '/public/teams?search[a]=1', '/public/teams?search=a&search=b', '/public/matches/%E0%A4%A', '/public/matches/%']) await send(null, 'GET', path);
    await send(null, 'POST', '/auth/login', '{"email":');
    await send(null, 'POST', '/auth/login', '[]');
    await send(null, 'POST', '/auth/login', 'null');
    const large = await send(null, 'POST', '/auth/login', { email: 'a@test.local', password: 'x'.repeat(200_000) });
    expect(faults).toEqual([]);
    expect(large.status).toBe(413);
    expect(await db.user.count()).toBeGreaterThanOrEqual(before);
  });
});
