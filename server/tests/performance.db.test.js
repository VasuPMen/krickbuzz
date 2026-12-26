import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPasswordService } from '../src/security/password.js';
import { PASSWORD, createScorer, eventually, prepareMatch, startApi } from './helpers/liveApi.js';
import { createMiniRedis } from './helpers/miniRedis.js';

// Phase 14 measurements. Not part of the normal test run: timings depend on the computer. Start it with
// scripts/measure-performance.js. Targets are in docs/system-testing.md. Redis is the stand-in from helpers/miniRedis.js.
const url = process.env.TEST_DATABASE_URL;
const run = process.env.MEASURE_PERFORMANCE === '1' && ['127.0.0.1', 'localhost'].includes(new URL(url).hostname) ? describe : describe.skip;

const VIEWERS = 500;
const MATCHES = 5;
const BALLS = 30;
/** Windows itself refuses more than about 200 connections in the same instant, whatever the server, so viewers arrive in groups. */
async function inGroups(items, open) {
  const done = [];
  for (let i = 0; i < items.length; i += 100) done.push(...await Promise.all(items.slice(i, i + 100).map(open)));
  return done;
}
const line = (label, times, target) => {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (p) => Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);
  console.log(`[PERF] ${label}: ${sorted.length} samples, median ${at(0.5)} ms, 95% ${at(0.95)} ms, slowest ${at(1)} ms${target ? `, target 95% under ${target} ms` : ''}`);
  return at(0.95);
};

run('Phase 14 performance', () => {
  const tag = `perf${Date.now()}`;
  const redis = createMiniRedis();
  let queries = 0;
  let db;
  let api;
  let matches;

  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: `${url}${url.includes('?') ? '&' : '?'}connection_limit=10` } }, log: [{ emit: 'event', level: 'query' }] });
    db.$on('query', () => { queries += 1; });
    await redis.start();
    api = await startApi({ prisma: db, redisUrl: redis.url(), env: { AUTH_RATE_LIMIT_MAX: '10000' } });
    await db.user.create({ data: { email: `super-${tag}@test.local`, passwordHash: await createPasswordService({ rounds: 10 }).hash(PASSWORD), displayName: 'Super', role: 'SUPER_ADMIN' } });
    const superAdmin = await api.login(`super-${tag}@test.local`);
    matches = [];
    for (let i = 0; i < MATCHES; i += 1) {
      const match = await prepareMatch(api, { superAdmin, label: `${i}-${tag}` });
      const scorer = createScorer(api, match);
      await scorer.start(1);
      matches.push({ match, scorer });
    }
  }, 120_000);
  afterAll(async () => { await api.stop(); await redis.stop(); await db.$disconnect(); });

  it(`${MATCHES} matches scored at once in front of ${VIEWERS} viewers`, async () => {
    const viewers = await inGroups(Array.from({ length: VIEWERS }, (_, i) => i), (i) => api.watch(null, matches[i % MATCHES].match.id));
    const saves = [];
    const delays = [];
    const savedAt = new Map();
    for (const [i, v] of viewers.entries()) {
      v.ws.on('message', (data) => {
        const m = JSON.parse(data);
        if (m.type === 'event') delays.push(Date.now() - savedAt.get(`${i % MATCHES}:${m.event.sequence}`));
      });
    }
    await Promise.all(matches.map(async ({ scorer }, k) => {
      for (let b = 0; b < BALLS; b += 1) {
        const at = performance.now();
        // The clock for a viewer starts when the operator presses save.
        savedAt.set(`${k}:${scorer.version + 1}`, Date.now());
        await scorer.ball(b % 7 === 3 ? {} : { batterRuns: 1 });
        saves.push(performance.now() - at);
      }
    }));
    await Promise.all(viewers.map((v, i) => v.reached(matches[i % MATCHES].scorer.version)));
    expect(viewers.filter((v) => v.closed)).toHaveLength(0);
    expect(viewers.every((v) => v.events.length === BALLS)).toBe(true);
    expect(line('save a ball', saves, 500)).toBeLessThan(500);
    expect(line('operator presses save until a viewer has the score', delays, 1000)).toBeLessThan(1000);

    // Everyone loses the connection and comes back at once, after more balls were bowled.
    await Promise.all(viewers.map((v) => v.drop()));
    for (const { scorer } of matches) for (let b = 0; b < 10; b += 1) await scorer.ball({ batterRuns: 1 });
    const at = performance.now();
    await inGroups(viewers, (v) => v.reconnect());
    console.log(`[PERF] ${VIEWERS} viewers reconnect and catch up on 10 balls: ${Math.round(performance.now() - at)} ms, target under 5000 ms`);
    expect(performance.now() - at).toBeLessThan(5000);
    expect(viewers.every((v, i) => v.sequence === matches[i % MATCHES].scorer.version && v.events.length === BALLS + 10)).toBe(true);
    for (const v of viewers) v.ws.terminate();
  }, 120_000);

  it('a queue of saved scores after Redis was away', async () => {
    await redis.stop();
    for (const { scorer } of matches) for (let b = 0; b < 40; b += 1) await scorer.ball({ batterRuns: 1 });
    const waiting = () => db.outboxEvent.count({ where: { publishedAt: null } });
    console.log(`[PERF] scores waiting while Redis was away: ${await waiting()}`);
    const at = performance.now();
    await redis.start();
    await eventually(async () => (await waiting()) === 0, 'the queue to empty', 30_000);
    console.log(`[PERF] queue emptied in ${Math.round(performance.now() - at)} ms, target under 10000 ms`);
    expect(performance.now() - at).toBeLessThan(10_000);
  }, 120_000);

  it('pages under load: 20 people at a time', async () => {
    const [{ match }] = matches;
    const operator = match.operator;
    const pages = [['home', null, '/public/home'], ['match list', null, '/public/matches'], ['live match', null, `/public/matches/${match.id}`], ['points table', null, `/public/tournaments/${match.cup.id}/points-table`],
      ['players', null, '/public/players?search=alpha'], ['scoring screen', operator, `/scoring/matches/${match.id}`], ['Admin matches', match.admin, '/admin-views/matches'], ['Admin tournament', match.admin, `/admin-views/tournaments/${match.cup.id}`]];
    const slow = [];
    for (const [label, who, path] of pages) {
      queries = 0;
      await api.ok(who, 'GET', path);
      const used = queries;
      const times = [];
      // The public limit of 300 requests a minute per visitor address stays on, so each page gets few requests.
      for (let round = 0; round < 2; round += 1) await Promise.all(Array.from({ length: 20 }, async () => { const at = performance.now(); await api.ok(who, 'GET', path); times.push(performance.now() - at); }));
      if (line(`${label} (${used} database queries)`, times, 500) >= 500) slow.push(label);
    }
    expect(slow).toEqual([]);
  }, 120_000);
});
