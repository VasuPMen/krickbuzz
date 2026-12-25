import pino from 'pino';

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
        'res.headers["set-cookie"]',
        'password',
        '*.password',
        '*.token',
        '*.secret',
        '*.JWT_SECRET',
        '*.REFRESH_TOKEN_SECRET',
        '*.DATABASE_URL',
        '*.REDIS_URL',
        '*.GROQ_API_KEY',
        '*.GEMINI_API_KEY',
      ],
      censor: '[REDACTED]',
    },
  });
}
