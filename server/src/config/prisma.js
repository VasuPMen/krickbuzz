import { PrismaClient } from '@prisma/client';

/**
 * Creates a Prisma client. Prisma connects lazily on first query,
 * so creating the client does not require the database to be reachable.
 */
export function createPrismaClient({ logger } = {}) {
  const prisma = new PrismaClient({
    log: [
      { emit: 'event', level: 'error' },
      { emit: 'event', level: 'warn' },
    ],
  });
  prisma.$on('error', (event) => logger?.error({ target: event.target }, 'prisma error'));
  prisma.$on('warn', (event) => logger?.warn({ target: event.target }, 'prisma warning'));
  return prisma;
}
