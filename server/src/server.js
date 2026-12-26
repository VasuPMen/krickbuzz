import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { loadEnv } from './config/env.js';
import { createLogger } from './config/logger.js';
import { createPrismaClient } from './config/prisma.js';
import { createRedisClient } from './config/redis.js';
import { createApp } from './app.js';
import { createRealtime } from './realtime/index.js';
import { assertStartupDatabase } from './config/databaseGuard.js';

// Local development reads the root .env. In production, platform variables are used instead.
const here = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(here, '../../.env'), quiet: true });

async function main() {
  let config;
  try {
    config = loadEnv();
  } catch (error) {
    // Plain stderr: the logger depends on configuration that failed to load.
    console.error(error.message);
    process.exit(1);
  }

  // Outside production, refuse to start against a known production database, before any connection is opened.
  try {
    assertStartupDatabase(config);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  const logger = createLogger({ level: config.LOG_LEVEL, nodeEnv: config.NODE_ENV });
  const prisma = config.DATABASE_URL ? createPrismaClient({ logger }) : null;
  const redis = config.REDIS_URL ? createRedisClient(config.REDIS_URL, { logger }) : null;

  if (redis) {
    // Connect eagerly; a failure here is logged and reported by /api/health, not fatal.
    redis.connect().catch(() => logger.warn('redis not reachable at startup'));
  }

  let realtime = null;
  const app = createApp({ config, logger, prisma, redis, onScoreSaved: () => realtime?.scoreSaved() });
  const server = app.listen(config.PORT, () => {
    logger.info({ port: config.PORT }, 'krikbuzz api listening');
  });
  if (app.locals.auth) {
    realtime = createRealtime({ server, config, auth: app.locals.auth, prisma, redis, logger });
    realtime.start();
  }

  const shutdown = (signal) => {
    logger.info({ signal }, 'shutting down');
    // Live connections would keep the server open, so they end first. Viewers reconnect and catch up.
    const liveStopped = realtime?.stop();
    server.close(async () => {
      await liveStopped;
      await Promise.allSettled([prisma?.$disconnect(), redis?.quit()]);
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main();
