import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import pino from 'pino';
import { loadEnv } from '../src/config/env.js';
import { createApp } from '../src/app.js';
import { AppError } from '../src/utils/AppError.js';
import { createErrorHandler } from '../src/middleware/errorHandler.js';

const silent = pino({ level: 'silent' });
const baseConfig = loadEnv({ NODE_ENV: 'test' });

const healthyPrisma = { $queryRaw: async () => [{ '?column?': 1 }] };
const failingPrisma = { $queryRaw: async () => { throw new Error('postgresql://user:secret@host/db refused'); } };
const healthyRedis = { ping: async () => 'PONG' };
const failingRedis = { ping: async () => { throw new Error('connect ECONNREFUSED rediss://secret'); } };

describe('environment validation', () => {
  it('applies safe defaults in development', () => {
    const env = loadEnv({});
    expect(env.PORT).toBe(4000);
    expect(env.NODE_ENV).toBe('development');
    expect(env.AI_PROVIDER).toBe('groq');
  });

  it('rejects an invalid PORT', () => {
    expect(() => loadEnv({ PORT: 'abc' })).toThrow(/PORT/);
  });

  it('rejects short JWT secrets', () => {
    expect(() => loadEnv({ JWT_SECRET: 'short' })).toThrow(/JWT_SECRET/);
  });

  it('requires database, redis and secrets in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(/DATABASE_URL.*REDIS_URL.*JWT_SECRET.*REFRESH_TOKEN_SECRET/s);
  });

  it('never includes configuration values in error messages', () => {
    try {
      loadEnv({ PORT: 'super-secret-value', JWT_SECRET: 'short-secret-value' });
      throw new Error('expected failure');
    } catch (error) {
      expect(error.message).not.toContain('super-secret-value');
      expect(error.message).not.toContain('short-secret-value');
    }
  });

  it('returns a frozen configuration object', () => {
    expect(Object.isFrozen(loadEnv({}))).toBe(true);
  });
});

describe('health endpoints', () => {
  it('GET /api/health/live returns ok without dependencies', async () => {
    const app = createApp({ config: baseConfig, logger: silent });
    const res = await request(app).get('/api/health/live');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('GET /api/health returns 200 when database and redis are up', async () => {
    const app = createApp({ config: baseConfig, logger: silent, prisma: healthyPrisma, redis: healthyRedis });
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body.checks.database.status).toBe('up');
    expect(res.body.checks.redis.status).toBe('up');
  });

  it('GET /api/health returns 503 when the database is down, without leaking the error', async () => {
    const app = createApp({ config: baseConfig, logger: silent, prisma: failingPrisma, redis: healthyRedis });
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.checks.database).toMatchObject({ status: 'down', error: 'unreachable' });
    expect(JSON.stringify(res.body)).not.toContain('postgresql://');
  });

  it('reports not_configured as unhealthy when dependencies are absent', async () => {
    const app = createApp({ config: baseConfig, logger: silent });
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.checks.database.status).toBe('not_configured');
    expect(res.body.checks.redis.status).toBe('not_configured');
  });

  it('reports a failing redis without leaking the URL', async () => {
    const app = createApp({ config: baseConfig, logger: silent, prisma: healthyPrisma, redis: failingRedis });
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.checks.redis.status).toBe('down');
    expect(JSON.stringify(res.body)).not.toContain('rediss://');
  });
});

describe('request handling', () => {
  it('returns a JSON 404 with a request id for unknown routes', async () => {
    const app = createApp({ config: baseConfig, logger: silent });
    const res = await request(app).get('/api/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(res.body.error.requestId).toBeTruthy();
  });

  it('reuses a safe incoming X-Request-Id', async () => {
    const app = createApp({ config: baseConfig, logger: silent });
    const res = await request(app).get('/api/health/live').set('X-Request-Id', 'abc12345-test');
    expect(res.headers['x-request-id']).toBe('abc12345-test');
  });

  it('replaces an unsafe X-Request-Id (log-injection guard)', async () => {
    const app = createApp({ config: baseConfig, logger: silent });
    // Spaces and angle brackets are valid header characters but fail the safe-ID format.
    const res = await request(app).get('/api/health/live').set('X-Request-Id', 'bad id<INJECT>');
    expect(res.headers['x-request-id']).not.toContain('INJECT');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('returns 400 for malformed JSON', async () => {
    const app = createApp({ config: baseConfig, logger: silent });
    const res = await request(app)
      .post('/api/health/live')
      .set('Content-Type', 'application/json')
      .send('{bad json');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('does not disclose the framework header', async () => {
    const app = createApp({ config: baseConfig, logger: silent });
    const res = await request(app).get('/api/health/live');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('error middleware', () => {
  function buildAppThrowing(error) {
    // Minimal Express app so the error path is exercised in isolation.
    const app = express();
    app.get('/boom', (req, res, next) => next(error));
    app.use(createErrorHandler(silent));
    return app;
  }

  it('maps AppError to its status and code', async () => {
    const app = buildAppThrowing(new AppError(403, 'FORBIDDEN', 'Not allowed'));
    const res = await request(app).get('/boom');
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'FORBIDDEN', message: 'Not allowed' });
  });

  it('returns a generic 500 for unexpected errors without leaking details', async () => {
    const app = buildAppThrowing(new Error('internal stack detail with secret-xyz'));
    const res = await request(app).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({ code: 'INTERNAL_ERROR', message: 'Internal server error' });
    expect(JSON.stringify(res.body)).not.toContain('secret-xyz');
  });
});

