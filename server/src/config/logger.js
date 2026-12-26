import pino from 'pino';

const URL_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s'"`)]+/gi;
const EMAIL_PATTERN = /[^\s@'"`]+@[^\s'"`]+/g;

/**
 * Serialises an error for logs without credentials, hosts or query text.
 * Driver and database errors (Prisma, ioredis, pg) are reduced to their class and code, because
 * their messages can contain connection strings or hostnames. Other messages keep their text,
 * with URLs and email addresses removed.
 */
export function safeError(error) {
  if (!error || typeof error !== 'object') return { message: '[non-error value]' };
  const name = typeof error.name === 'string' ? error.name : 'Error';
  const code = typeof error.code === 'string' ? error.code : undefined;
  const isDriverError = /^(Prisma|Redis|MongoServer|Postgres)/.test(name) || code?.startsWith('P');
  const scrub = (text) => String(text).replace(URL_PATTERN, '[url]').replace(EMAIL_PATTERN, '[email]');
  return {
    name,
    ...(code ? { code } : {}),
    message: isDriverError ? `${name} (see error code)` : scrub(error.message ?? ''),
  };
}

/**
 * Creates the structured application logger.
 * Sensitive fields are redacted so tokens, passwords and keys are never written to logs.
 */
export function createLogger({ level = 'info', nodeEnv = 'development' } = {}) {
  return pino({
    level,
    base: { service: 'krikbuzz-api', env: nodeEnv },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-krikbuzz-proxy"]',
        'res.headers["set-cookie"]',
        'password',
        '*.password',
        '*.token',
        '*.secret',
        '*.JWT_SECRET',
        '*.REFRESH_TOKEN_SECRET',
        '*.PROXY_SECRET',
        '*.DATABASE_URL',
        '*.REDIS_URL',
        '*.GROQ_API_KEY',
        '*.GEMINI_API_KEY',
      ],
      censor: '[REDACTED]',
    },
  });
}
