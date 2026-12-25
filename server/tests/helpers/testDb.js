import { PrismaClient } from '@prisma/client';

/**
 * One Prisma client per test process, so every database test file shares a single connection pool.
 * Vitest runs database test files one at a time (see vitest.config.js), so the pool is never
 * duplicated by parallel workers.
 *
 * The connection limit is explicit. It is deliberately small: on this 12-core machine Prisma's
 * default pool is about 25 connections, and a 25-way burst of new connections reproduced P1001
 * from the Neon pooler. Retries (connectionRetry.js) cover the remaining transient failures.
 * The value 5 is a conservative choice, not a measured optimum.
 */
export const TEST_CONNECTION_LIMIT = 5;

let instance = null;

export function getTestDb(url) {
  if (!url) throw new Error('TEST_DATABASE_URL is required for database tests');
  if (!instance) {
    const withLimit = new URL(url);
    withLimit.searchParams.set('connection_limit', String(TEST_CONNECTION_LIMIT));
    instance = new PrismaClient({ datasources: { db: { url: withLimit.toString() } } });
  }
  return instance;
}

/** Disconnects the shared client. The next getTestDb call creates a fresh one. Safe to call twice. */
export async function closeTestDb() {
  if (!instance) return;
  const client = instance;
  instance = null;
  await client.$disconnect();
}
