const CHECK_TIMEOUT_MS = 3000;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs one dependency check and reports status, latency and a safe error code.
 * Raw error messages are not returned, because they can contain connection strings.
 */
async function runCheck(name, logger, fn) {
  if (!fn) return { status: 'not_configured' };
  const started = Date.now();
  try {
    await withTimeout(fn(), CHECK_TIMEOUT_MS);
    return { status: 'up', latencyMs: Date.now() - started };
  } catch (error) {
    // Log the error class only. Driver messages can include hosts and connection details.
    logger?.warn({ check: name, errorName: error.name }, 'health check failed');
    return { status: 'down', latencyMs: Date.now() - started, error: 'unreachable' };
  }
}

/**
 * Builds health checks against real dependencies.
 * Database check runs SELECT 1 through Prisma; Redis check sends PING.
 */
export function createHealthService({ prisma, redis, logger }) {
  const checks = {
    database: prisma ? () => prisma.$queryRaw`SELECT 1` : null,
    redis: redis ? () => redis.ping().then((reply) => {
      if (reply !== 'PONG') throw new Error('unexpected ping reply');
    }) : null,
  };

  return {
    liveness() {
      return { status: 'ok', uptimeSeconds: Math.round(process.uptime()) };
    },

    async readiness() {
      const database = await runCheck('database', logger, checks.database);
      const redisStatus = await runCheck('redis', logger, checks.redis);
      const healthy = database.status === 'up' && redisStatus.status === 'up';
      return {
        healthy,
        body: {
          status: healthy ? 'ok' : 'degraded',
          checks: { database, redis: redisStatus },
        },
      };
    },
  };
}
