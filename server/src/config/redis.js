import { Redis } from 'ioredis';

/**
 * Creates a Redis client for Upstash (rediss:// URLs use TLS automatically).
 * lazyConnect and no offline queue mean a down Redis fails fast
 * instead of silently buffering commands.
 */
export function createRedisClient(url, { logger } = {}) {
  const client = new Redis(url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 5000,
    retryStrategy: (attempt) => Math.min(attempt * 500, 5000),
  });
  client.on('error', (error) => {
    // Log only the error name: connection errors can contain the URL.
    logger?.error({ errorName: error.name }, 'redis connection error');
  });
  return client;
}
