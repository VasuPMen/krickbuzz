import { createServer } from 'node:http';
import net from 'node:net';
import { expect } from 'vitest';
import WebSocket from 'ws';
import { createApp } from '../../src/app.js';
import { loadEnv } from '../../src/config/env.js';
import { createRedisClient } from '../../src/config/redis.js';
import { createRealtime } from '../../src/realtime/index.js';
import { applyEvent, createInnings } from '../../src/scoring/engine.js';
import { FORMAT_RULES } from '../../src/scoring/rules.js';
import { createRetryLogger } from './retryLogger.js';
import { complete } from './scoring.js';

// Whole-system test tools: a complete API process on a real port, used only through HTTP and WebSocket.
export const ORIGIN = 'http://localhost:5173';
export const PASSWORD = 'correct-horse-battery';
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

export async function eventually(test, what = 'condition', ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await test();
    if (found) return found;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(50);
  }
}

/** One complete API process: HTTP, publisher, stream reader, notifications and WebSocket. `redisUrl` may be null. */
export async function startApi({ prisma, redisUrl = null, env = {}, aiModels }) {
  const config = loadEnv({ NODE_ENV: 'test', JWT_SECRET: process.env.TEST_JWT_SECRET, REFRESH_TOKEN_SECRET: process.env.TEST_REFRESH_SECRET, BCRYPT_ROUNDS: '10', AUTH_RATE_LIMIT_MAX: '1000', FRONTEND_URL: ORIGIN, ...env });
  const logger = createRetryLogger();
  const redis = redisUrl && createRedisClient(redisUrl);
  let realtime;
  const app = createApp({ config, logger, prisma, redis, aiModels, onScoreSaved: () => realtime.scoreSaved() });
  const server = createServer(app);
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  realtime = createRealtime({
    server, config, auth: app.locals.auth, prisma, redis, logger,
    options: { reconcileWithoutRedisMs: 150, publisher: { retryMs: 50, maxRetryMs: 200 }, notifier: { retryMs: 50, maxRetryMs: 200 }, consumer: { blockMs: 300, retryMs: 50, maxRetryMs: 200 } },
  });
  await redis?.connect().catch(() => {});
  realtime.start();
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api`;

  async function call(who, method, path, body, headers = {}) {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${who.token}` } : {}), ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
  }
  /** Sends a request that must succeed and returns its body. */
  async function ok(who, method, path, body) {
    const res = await call(who, method, path, body);
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)?.slice(0, 300)}`).toBeLessThan(300);
    return res.body;
  }
  async function login(email) {
    const { accessToken, user } = await ok(null, 'POST', '/auth/login', { email, password: PASSWORD });
    return { token: accessToken, id: user.id, email };
  }
  async function stop() {
    await realtime.stop();
    redis?.disconnect();
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
  return { base, port, realtime, call, ok, login, stop, watch: (who, matchId) => openViewer(port, who, matchId) };
}

/** A viewer on a real WebSocket. `who` null is a visitor. It keeps its place when it reconnects, like the website. */
async function openViewer(port, who, matchId) {
  const viewer = { events: [], state: null, closed: false };
  async function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { origin: ORIGIN });
    viewer.ws = ws;
    viewer.closed = false;
    let subscribed = false;
    ws.on('message', (data) => {
      const m = JSON.parse(data);
      if (m.type === 'error') viewer.error = m.code;
      if (m.type === 'subscribed') { subscribed = true; viewer.state = m.state; viewer.sequence = m.sequence; }
      if (m.type === 'event') { viewer.events.push(m.event); viewer.state = m.event.payload.state; viewer.sequence = m.event.sequence; }
    });
    ws.on('close', () => { viewer.closed = true; });
    ws.on('error', () => {});
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    ws.send(JSON.stringify(who ? { type: 'auth', token: who.token } : { type: 'guest' }));
    ws.send(JSON.stringify({ type: 'subscribe', matchId, ...(viewer.sequence === undefined ? {} : { lastSequence: viewer.sequence }) }));
    await eventually(() => subscribed || viewer.error, 'a subscription');
  }
  viewer.reconnect = connect;
  viewer.drop = async () => { viewer.ws.terminate(); await eventually(() => viewer.closed, 'the connection to close'); };
  viewer.reached = (sequence) => eventually(() => viewer.sequence === sequence, `sequence ${sequence}, at ${viewer.sequence}`);
  await connect();
  return viewer;
}

/** Everything an Admin does before a match, through the API only. Returns the ids the operator needs. */
export async function prepareMatch(api, { superAdmin, label }) {
  await api.ok(superAdmin, 'POST', '/super-admin/admins', { email: `admin-${label}@test.local`, password: PASSWORD, displayName: `Admin ${label}` });
  const admin = await api.login(`admin-${label}@test.local`);
  const day = new Date().toISOString();
  const cup = await api.ok(admin, 'POST', '/admin/tournaments', { name: `Cup ${label}`, format: 'T20I', startDate: day, endDate: day });
  const teams = [];
  for (const [name, countryCode] of [['Alpha', 'AAA'], ['Bravo', 'BBB']]) {
    const team = await api.ok(admin, 'POST', '/admin/teams', { name: `${name} ${label}`, countryCode });
    await api.ok(admin, 'POST', `/admin/tournaments/${cup.id}/teams`, { teamId: team.id });
    const squad = await api.ok(admin, 'POST', '/admin/squads', { tournamentId: cup.id, teamId: team.id });
    const players = [];
    for (let i = 1; i <= 11; i += 1) {
      const player = await api.ok(admin, 'POST', '/admin/players', { fullName: `${name} ${i} ${label}`, role: 'ALL_ROUNDER', teamId: team.id });
      await api.ok(admin, 'POST', `/admin/squads/${squad.id}/players`, { playerId: player.id });
      players.push(player.id);
    }
    teams.push({ id: team.id, name: team.name, players });
  }
  await api.ok(admin, 'PATCH', `/admin/tournaments/${cup.id}/status`, { status: 'ACTIVE' });
  const venue = await api.ok(admin, 'POST', '/admin/venues', { name: `Ground ${label}`, city: 'City', country: 'Land' });
  const match = await api.ok(admin, 'POST', '/admin/matches', { tournamentId: cup.id, teamAId: teams[0].id, teamBId: teams[1].id, venueId: venue.id, scheduledStart: day });
  for (const team of teams) await api.ok(admin, 'PUT', `/admin/matches/${match.id}/playing-xi`, { teamId: team.id, playerIds: team.players });
  await api.ok(admin, 'PUT', `/admin/matches/${match.id}/toss`, { winnerTeamId: teams[0].id, decision: 'BAT' });
  const { id: operatorId } = await api.ok(admin, 'POST', '/admin/operators', { email: `op-${label}@test.local`, password: PASSWORD, displayName: `Operator ${label}` });
  await api.ok(admin, 'POST', `/admin/matches/${match.id}/operator`, { operatorId });
  await api.ok(admin, 'POST', `/admin/matches/${match.id}/ready`);
  return { admin, cup, teams, id: match.id, operator: await api.login(`op-${label}@test.local`) };
}

/** An operator scoring one match over HTTP. It sends plain cricket events and keeps only the versions the server returns. */
export function createScorer(api, match) {
  const path = `/scoring/matches/${match.id}`;
  let n = 0;
  let state;
  const s = {
    version: 0, innings: null, api,
    async start(number) {
      const [batting, bowling] = (number === 1 ? match.teams : [...match.teams].reverse()).map((t) => t.players);
      const saved = await s.api.ok(match.operator, 'POST', `${path}/innings`, { expectedVersion: s.version, strikerId: batting[0], nonStrikerId: batting[1], bowlerId: bowling[0] });
      state = createInnings({ rules: FORMAT_RULES.T20I, battingXI: batting, bowlingXI: bowling, target: saved.innings.target });
      s.version = saved.matchVersion;
      s.innings = saved.innings;
      return saved;
    },
    /** The request for the next ball, so a test can send it twice or in parallel. */
    command(event) {
      n += 1;
      return { idempotencyKey: `sys-${match.id}-${n}`, expectedVersion: s.innings.version, event: complete(state, event) };
    },
    send: (command) => s.api.call(match.operator, 'POST', `${path}/innings/${s.innings.inningsId}/deliveries`, command),
    accept(command, saved) {
      state = applyEvent(state, command.event);
      s.version = saved.matchVersion;
      s.innings = saved.innings;
    },
    async ball(event = {}) {
      const command = s.command(event);
      const res = await s.send(command);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      s.accept(command, res.body);
      return res.body;
    },
    async endInnings() { s.version = (await s.api.ok(match.operator, 'POST', `${path}/innings/${s.innings.inningsId}/complete`, { expectedVersion: s.innings.version })).matchVersion; },
    async endMatch() { const saved = await s.api.ok(match.operator, 'POST', `${path}/complete`, { expectedVersion: s.version }); s.version = saved.matchVersion; return saved; },
  };
  return s;
}

/** Stands between the API and PostgreSQL so a test can cut every database connection and bring them back. */
export async function createDatabaseProxy(url) {
  const target = new URL(url);
  const sockets = new Set();
  let port = 0;
  let server;
  const up = () => new Promise((resolve) => {
    if (server?.listening) { resolve(); return; }
    server = net.createServer((client) => {
      const upstream = net.connect(Number(target.port || 5432), target.hostname);
      for (const [a, b] of [[client, upstream], [upstream, client]]) { sockets.add(a); a.on('error', () => {}); a.on('close', () => { sockets.delete(a); b.destroy(); }); a.pipe(b); }
    });
    server.listen(port, '127.0.0.1', () => { port = server.address().port; resolve(); });
  });
  await up();
  const through = new URL(url);
  through.hostname = '127.0.0.1';
  through.port = String(port);
  return { url: through.toString(), up, down: () => new Promise((resolve) => { server.close(() => resolve()); for (const s of sockets) s.destroy(); }) };
}
