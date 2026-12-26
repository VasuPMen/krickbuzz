import { createServer } from 'node:http';
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { createRedisClient } from '../src/config/redis.js';
import { createRealtime } from '../src/realtime/index.js';
import { createPasswordService } from '../src/security/password.js';
import { getTestDb, closeTestDb } from './helpers/testDb.js';
import { createMiniRedis } from './helpers/miniRedis.js';
import { createRetryLogger } from './helpers/retryLogger.js';

// Phase 8 end to end: HTTP scoring, PostgreSQL outbox, publisher, stream, WebSocket viewers. PostgreSQL is real; Redis is
// the stand-in from helpers/miniRedis.js. Runs ONLY with TEST_DATABASE_URL set.
const testUrl = process.env.TEST_DATABASE_URL;
if (process.env.REQUIRE_DATABASE_TESTS === '1' && !testUrl) {
  throw new Error('REQUIRE_DATABASE_TESTS=1 but TEST_DATABASE_URL is not set: the database suite cannot run');
}
const describeDb = testUrl ? (name, fn) => describe(name, fn, 60_000) : describe.skip;
const ORIGIN = 'http://localhost:5173';
const STREAM = 'krikbuzz:test:match-events';

describeDb('Phase 8 live updates against PostgreSQL', () => {
  const PASSWORD = 'correct-horse-battery';
  const tag = `p8${Date.now()}`;
  const redis = createMiniRedis();
  const running = new Set();
  const viewers = new Set();
  let db;
  let config;
  let passwordHash;
  let admin;
  let n = 0;

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();
    await redis.start();
    config = loadEnv({ NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET, BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000', FRONTEND_URL: ORIGIN });
    passwordHash = await createPasswordService({ rounds: 10 }).hash(PASSWORD);
    // Leftovers from other suites on this database would only slow the publisher down.
    await db.outboxEvent.updateMany({ where: { publishedAt: null }, data: { publishedAt: new Date() } });
  });
  afterEach(async () => {
    for (const v of viewers) v.ws.terminate();
    viewers.clear();
    for (const api of [...running]) await api.stop();
  });
  afterAll(async () => { await redis.stop(); await closeTestDb(); });

  /** One API process: HTTP, publisher, stream reader and WebSocket server. The long normal check proves events come by Redis. */
  async function startApi({ withoutRedisMs = 150 } = {}) {
    const logger = createRetryLogger();
    const client = createRedisClient(redis.url());
    let realtime;
    const server = createServer(createApp({ config, logger, prisma: db, redis: client, onScoreSaved: () => realtime.scoreSaved() }));
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const app = server.listeners('request')[0];
    realtime = createRealtime({
      server, config, auth: app.locals.auth, prisma: db, redis: client, logger,
      options: { reconcileMs: 600_000, reconcileWithoutRedisMs: withoutRedisMs, publisher: { retryMs: 50, maxRetryMs: 200 }, consumer: { blockMs: 300, retryMs: 50, maxRetryMs: 200 }, sockets: { heartbeatMs: 600_000, authTimeoutMs: 400 } },
    });
    await client.connect().catch(() => {});
    realtime.start();
    const { port } = server.address();
    const api = {
      realtime, port,
      async call(who, method, path, body) {
        const res = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${who.token}` } : {}) }, body: body && JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
      },
      async stop() {
        if (!running.delete(api)) return;
        await realtime.stop();
        client.disconnect();
        server.closeAllConnections();
        await new Promise((resolve) => { server.close(resolve); });
      },
    };
    running.add(api);
    return api;
  }

  async function account(api, role) {
    n += 1;
    const user = await db.user.create({ data: { email: `${role.toLowerCase()}${n}-${tag}@test.local`, passwordHash, displayName: role, role } });
    const res = await api.call(null, 'POST', '/auth/login', { email: user.email, password: PASSWORD });
    return { id: user.id, token: res.body.accessToken };
  }

  /** A started match with its own operator, who can score through any API process. */
  async function liveMatch(api) {
    admin ??= await account(api, 'ADMIN');
    n += 1;
    const operator = await account(api, 'SCORING_OPERATOR');
    const label = `${n} ${tag}`;
    const teams = [];
    for (const [name, countryCode] of [['Alpha', 'AAA'], ['Bravo', 'BBB']]) teams.push(await db.team.create({ data: { name: `${name} ${label}`, countryCode } }));
    const ids = teams.map((t, k) => Array.from({ length: 11 }, (_, i) => `${'ab'[k]}${String(i).padStart(2, '0')}-${n}-${tag}`));
    await db.player.createMany({ data: teams.flatMap((t, k) => ids[k].map((id, i) => ({ id, fullName: `${'AB'[k]} ${i + 1}`, role: 'BATTER', teamId: t.id }))) });
    const tournament = await db.tournament.create({ data: { name: `Cup ${label}`, format: 'T20I', startDate: new Date(), endDate: new Date(), createdById: admin.id } });
    const venue = await db.venue.create({ data: { name: `Ground ${label}`, city: 'C', country: 'L' } });
    const match = await db.match.create({ data: { tournamentId: tournament.id, format: 'T20I', teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id, scheduledStart: new Date(), status: 'READY', createdById: admin.id } });
    await db.playingXIEntry.createMany({ data: teams.flatMap((t, k) => ids[k].map((playerId, i) => ({ matchId: match.id, teamId: t.id, playerId, battingPosition: i + 1 }))) });
    await db.toss.create({ data: { matchId: match.id, winnerTeamId: teams[0].id, decision: 'BAT', decidedById: admin.id } });
    await db.matchAssignment.create({ data: { matchId: match.id, operatorId: operator.id, assignedById: admin.id } });
    const base = `/scoring/matches/${match.id}`;
    const m = {
      id: match.id, operator, version: 0,
      async start(via = api) {
        const res = await via.call(operator, 'POST', `${base}/innings`, { expectedVersion: 0, strikerId: ids[0][0], nonStrikerId: ids[0][1], bowlerId: ids[1][0] });
        m.innings = res.body.innings;
        return res;
      },
      /** Boundary fours keep the same batter on strike, so any number of them up to an over is a valid sequence. */
      send: (event = {}, via = api) => via.call(operator, 'POST', `${base}/innings/${m.innings.inningsId}/deliveries`, {
        idempotencyKey: `key-${tag}-${n += 1}`, expectedVersion: m.innings.version,
        event: { batterId: ids[0][0], nonStrikerId: ids[0][1], bowlerId: ids[1][0], batterRuns: 4, isBoundary: true, ...event },
      }),
      async score(count = 1, via = api) {
        for (let i = 0; i < count; i += 1) {
          const res = await m.send({}, via);
          expect(res.status, JSON.stringify(res.body)).toBe(201);
          m.innings = res.body.innings;
        }
      },
      correct: (via = api) => via.call(operator, 'GET', `${base}/innings/${m.innings.inningsId}/history`).then((h) => via.call(operator, 'POST', `${base}/innings/${m.innings.inningsId}/corrections`, {
        idempotencyKey: `key-${tag}-${n += 1}`, expectedVersion: m.innings.version, reason: 'Not a run', corrections: [{ action: 'REVERSE', deliveryId: h.body.items[0].id }],
      })),
    };
    await m.start();
    return m;
  }

  /** A real WebSocket client that records everything it is sent. */
  function connect(api, who, { origin = ORIGIN, path = '/api/live' } = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${api.port}${path}`, { origin });
    const got = [];
    const waits = new Set();
    const check = () => { for (const w of waits) w(); };
    const v = {
      ws, got, closed: null, failed: null,
      send: (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m)),
      until: (test, what = 'expected message') => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waits.delete(look); reject(new Error(`timed out waiting for ${what}; got ${JSON.stringify(got).slice(0, 400)}`)); }, 8000);
        const look = () => { const found = test(v); if (found) { clearTimeout(timer); waits.delete(look); resolve(found); } };
        waits.add(look);
        look();
      }),
      events: (matchId) => got.filter((m) => m.type === 'event' && m.event.matchId === matchId).map((m) => m.event),
      sequences: (matchId) => v.events(matchId).map((e) => e.sequence),
      reached: (matchId, sequence) => v.until(() => v.sequences(matchId).at(-1) === sequence, `sequence ${sequence}`),
      async watch(matchId, lastSequence) {
        v.send({ type: 'subscribe', matchId, lastSequence });
        return v.until(() => got.findLast((m) => (m.type === 'subscribed' || m.type === 'error') && m.matchId === matchId), 'subscription');
      },
    };
    ws.on('message', (data) => { got.push(JSON.parse(data)); check(); });
    ws.on('close', (code) => { v.closed = code; check(); });
    ws.on('error', (error) => { v.failed = error.message; check(); });
    viewers.add(v);
    v.ready = new Promise((resolve) => { ws.on('open', () => { if (who) v.send({ type: 'auth', token: who.token }); resolve(v); }); });
    return v.ready;
  }

  const published = (matchId) => redis.entries(STREAM).map(([, fields]) => JSON.parse(fields[1])).filter((e) => e.matchId === matchId).map((e) => e.sequence);
  const pending = (matchId) => db.outboxEvent.count({ where: { matchId, publishedAt: null } });
  const eventually = async (test) => { for (let i = 0; i < 160; i += 1) { if (await test()) return; await new Promise((r) => { setTimeout(r, 50); }); } throw new Error('condition was never met'); };

  it('one Admin, two operators, two matches at once: every viewer gets the same ordered state of the matches it watches', async () => {
    // No database checks here, so every live event below must have travelled through the stream.
    const redisOnly = { withoutRedisMs: 600_000 };
    const [api, second] = [await startApi(redisOnly), await startApi(redisOnly)];
    const [a, b] = [await liveMatch(api), await liveMatch(api)];
    const users = [await account(api, 'USER'), await account(api, 'USER'), await account(api, 'USER')];
    const [onlyA, onlyB, both] = [await connect(api, users[0]), await connect(second, users[1]), await connect(second, users[2])];
    const [boss, scorer] = [await connect(api, admin), await connect(second, a.operator)];
    await Promise.all([onlyA.watch(a.id), onlyB.watch(b.id), both.watch(a.id), both.watch(b.id), boss.watch(a.id), scorer.watch(a.id)]);
    await Promise.all([a.score(5, api), b.score(5, second)]);
    const corrected = await a.correct();
    expect(corrected.status).toBe(201);
    await Promise.all([onlyA, both, boss, scorer].map((v) => v.reached(a.id, 7)));
    await Promise.all([onlyB, both].map((v) => v.reached(b.id, 6)));

    for (const v of [onlyA, both, boss, scorer]) expect(v.events(a.id)).toEqual(onlyA.events(a.id));
    expect(both.events(b.id)).toEqual(onlyB.events(b.id));
    expect(onlyA.sequences(a.id)).toEqual([2, 3, 4, 5, 6, 7]);
    expect([onlyA.events(b.id), onlyB.events(a.id), scorer.events(b.id)]).toEqual([[], [], []]);
    expect(onlyA.events(a.id).at(-1)).toMatchObject({ type: 'SCORE_CORRECTED', version: 1, inningsId: a.innings.inningsId, payload: { state: { status: 'LIVE', innings: [{ total: 16 }] } } });
    expect(onlyA.events(a.id)[0].payload.delivery).toMatchObject({ label: '4', text: 'B 1 to A 1: FOUR' });
    // What viewers were told is what the database holds.
    expect(await db.scorecard.findUnique({ where: { inningsId: a.innings.inningsId } })).toMatchObject({ totalRuns: 16 });
    expect((await db.match.findUnique({ where: { id: a.id } })).version).toBe(7);
    // Two publishers were running: each match is still in order on the stream, and nothing is left behind.
    await eventually(async () => await pending(a.id) + await pending(b.id) === 0);
    for (const [m, last] of [[a, 7], [b, 6]]) expect(published(m.id)).toEqual(Array.from({ length: last }, (_, i) => i + 1));
  });

  it('a refused delivery, a repeated one and a rolled-back one are never announced', async () => {
    const api = await startApi();
    const m = await liveMatch(api);
    const v = await connect(api, await account(api, 'USER'));
    await v.watch(m.id);
    expect((await m.send({ extraType: 'WIDE' })).status).toBe(422);
    // The event itself cannot be saved, so the delivery and its statistics must disappear with it.
    const blocker = { id: `block-${tag}`, matchId: m.id, sequence: 2, eventType: 'TEST', payload: {} };
    await db.outboxEvent.create({ data: { ...blocker, publishedAt: new Date() } });
    expect((await m.send()).status).toBe(500);
    expect(await db.delivery.count({ where: { inningsId: m.innings.inningsId } })).toBe(0);
    expect(await db.matchEvent.count({ where: { matchId: m.id } })).toBe(1);
    expect((await db.match.findUnique({ where: { id: m.id } })).version).toBe(1);
    await db.outboxEvent.delete({ where: { id: blocker.id } });
    await m.score();
    await v.reached(m.id, 2);
    expect(v.events(m.id)).toHaveLength(1);
    expect(published(m.id)).toEqual([1, 2]);
  });

  it('while Redis is away scores are still saved and still reach viewers, and everything is published in order afterwards', async () => {
    const api = await startApi();
    const m = await liveMatch(api);
    const v = await connect(api, await account(api, 'USER'));
    await v.watch(m.id);
    await m.score();
    await v.reached(m.id, 2);
    await redis.stop();
    await m.score(3);
    await v.reached(m.id, 5);
    await eventually(async () => (await db.outboxEvent.findFirst({ where: { matchId: m.id, publishedAt: null }, orderBy: { sequence: 'asc' } }))?.attempts > 0);
    expect(await pending(m.id)).toBe(3);
    await redis.start();
    await eventually(async () => await pending(m.id) === 0);
    await m.score();
    await v.reached(m.id, 6);
    expect(v.sequences(m.id)).toEqual([2, 3, 4, 5, 6]);
    const order = published(m.id);
    expect([...new Set(order)]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });

  it('a publisher that stops with events waiting: the next one publishes them', async () => {
    const first = await startApi();
    const m = await liveMatch(first);
    await eventually(async () => await pending(m.id) === 0);
    await redis.stop();
    await m.score(2);
    await first.stop();
    await redis.start();
    expect(await pending(m.id)).toBe(2);
    await startApi();
    await eventually(async () => await pending(m.id) === 0);
    expect([...new Set(published(m.id))]).toEqual([1, 2, 3]);
  });

  it('duplicates, late events and gaps on the stream never reach a viewer out of order', async () => {
    const api = await startApi();
    const m = await liveMatch(api);
    const v = await connect(api, await account(api, 'USER'));
    await v.watch(m.id);
    await m.score(2);
    await v.reached(m.id, 3);
    const copies = redis.entries(STREAM).map(([, f]) => f).filter((f) => JSON.parse(f[1]).matchId === m.id);
    for (const f of [...copies].reverse()) redis.add(STREAM, f);
    redis.add(STREAM, ['event', 'not json']);
    // A gap: events 4 and 5 are saved while nothing is published, and only 5 arrives.
    const { eventId, ...newest } = JSON.parse(copies.at(-1)[1]);
    await api.realtime.publisher.stop();
    await m.score(2);
    redis.add(STREAM, ['event', JSON.stringify({ ...newest, eventId, sequence: 5 })]);
    await v.reached(m.id, 5);
    expect(v.sequences(m.id)).toEqual([2, 3, 4, 5]);
    expect(v.events(m.id).map((e) => e.payload.state.innings[0].total)).toEqual([4, 8, 12, 16]);
  });

  it('a returning viewer signs in again and gets what it missed, then the official state, then live events', async () => {
    const api = await startApi();
    const m = await liveMatch(api);
    const user = await account(api, 'USER');
    const v = await connect(api, user);
    await v.watch(m.id);
    await m.score();
    await v.reached(m.id, 2);
    v.ws.terminate();
    await m.score(3);
    const back = await connect(api, user);
    expect(await back.watch(m.id, 2)).toMatchObject({ type: 'subscribed', sequence: 5, state: { innings: [{ total: 16 }] } });
    expect(back.sequences(m.id)).toEqual([3, 4, 5]);
    await m.score();
    await back.reached(m.id, 6);
    expect(back.got.map((g) => g.type)).toEqual(['authenticated', 'event', 'event', 'event', 'subscribed', 'event']);
  });

  it('subscriptions: operators and Admins are limited to their own matches, and nobody watches without signing in', async () => {
    const api = await startApi();
    const [a, b] = [await liveMatch(api), await liveMatch(api)];
    const denied = { type: 'error', code: 'FORBIDDEN' };
    const operator = await connect(api, a.operator);
    expect(await operator.watch(b.id)).toMatchObject(denied);
    expect(await operator.watch('no-such-match')).toMatchObject(denied);
    expect(await operator.watch(a.id)).toMatchObject({ type: 'subscribed' });
    expect(await (await connect(api, await account(api, 'ADMIN'))).watch(a.id)).toMatchObject(denied);
    expect(await (await connect(api, await account(api, 'SUPER_ADMIN'))).watch(a.id)).toMatchObject({ type: 'subscribed' });
    await b.score();
    await a.score();
    await operator.reached(a.id, 2);
    expect(operator.events(b.id)).toEqual([]);

    // A visitor may watch, but gains nothing else.
    const guest = await connect(api, null);
    guest.send({ type: 'guest' });
    expect(await guest.watch(a.id)).toMatchObject({ type: 'subscribed', sequence: 2 });
    guest.send({ type: 'auth', token: a.operator.token });
    await guest.until(() => guest.got.at(-1).code === 'INVALID_MESSAGE');
    await api.realtime.sockets.heartbeat();
    await a.score();
    await guest.reached(a.id, 3);

    const anonymous = await connect(api, null);
    anonymous.send({ type: 'subscribe', matchId: a.id });
    const silent = await connect(api, null);
    const forged = await connect(api, { token: 'not-a-token' });
    for (const v of [anonymous, silent, forged]) { await v.until(() => v.closed); expect(v.closed).toBe(4401); expect(v.got).toEqual([]); }
  });

  it('refuses other websites, other paths and bad messages, and stops after unsubscribe', async () => {
    const api = await startApi();
    const m = await liveMatch(api);
    const user = await account(api, 'USER');
    for (const [options, status] of [[{ origin: 'https://evil.example' }, 403], [{ path: '/api/other' }, 404]]) {
      connect(api, user, options);
      const v = [...viewers].at(-1);
      await v.until(() => v.failed);
      expect(v.failed).toContain(String(status));
    }
    const v = await connect(api, user);
    for (const bad of ['{', '{"type":"score","runs":6}', JSON.stringify({ type: 'subscribe', matchId: m.id, role: 'ADMIN' })]) v.send(bad);
    await v.until(() => v.got.filter((g) => g.code === 'INVALID_MESSAGE').length === 3);
    await v.watch(m.id);
    v.send({ type: 'unsubscribe', matchId: m.id });
    await v.until(() => v.got.at(-1).type === 'unsubscribed');
    await m.score();
    await eventually(async () => await pending(m.id) === 0);
    expect(v.events(m.id)).toEqual([]);
    for (let i = 0; i < 60; i += 1) v.send('{');
    await v.until(() => v.closed);
    expect(v.closed).toBe(1008);
  });

  it('heartbeat: a suspended user and a dead connection are dropped and cleaned up; a healthy one stays', async () => {
    const api = await startApi();
    const m = await liveMatch(api);
    const [bad, good] = [await account(api, 'USER'), await account(api, 'USER')];
    const [suspended, healthy, dead] = [await connect(api, bad), await connect(api, good), await connect(api, good)];
    await Promise.all([suspended.watch(m.id), healthy.watch(m.id), dead.watch(m.id)]);
    dead.ws._socket.pause(); // Stops answering without closing.
    await db.user.update({ where: { id: bad.id }, data: { status: 'SUSPENDED' } });
    await api.realtime.sockets.heartbeat();
    await suspended.until(() => suspended.closed);
    expect(suspended.closed).toBe(4401);
    await new Promise((r) => { setTimeout(r, 200); });
    await api.realtime.sockets.heartbeat();
    await eventually(() => api.realtime.sockets.connectionCount() === 1);
    await m.score();
    await healthy.reached(m.id, 2);
    healthy.ws.close();
    await eventually(() => api.realtime.hub.watchedMatches() === 0);
  });
});
