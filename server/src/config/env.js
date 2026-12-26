import { z } from 'zod';

const optionalSecret = z.string().min(32, 'must be at least 32 characters').optional();

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    // Only the origin is kept: a trailing slash would never match what browsers send.
    FRONTEND_URL: z.url().transform((value) => new URL(value).origin).default('http://localhost:5173'),
    API_BASE_URL: z.url().default('http://localhost:4000'),
    DATABASE_URL: z.string().min(1).optional(),
    REDIS_URL: z.string().min(1).optional(),
    JWT_SECRET: optionalSecret,
    JWT_EXPIRES_IN: z.string().default('15m'),
    REFRESH_TOKEN_SECRET: optionalSecret,
    REFRESH_TOKEN_EXPIRES_IN: z.string().default('7d'),
    BCRYPT_ROUNDS: z.coerce.number().int().min(10).max(15).default(12),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(10000).default(20),
    // Number of reverse proxies in front of the API that append to X-Forwarded-For. Must match the
    // real deployment: a wrong value lets clients spoof their IP and bypass rate limits.
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).optional(),
    // Shared with the website's proxy (Vercel). When set, requests that did not come through it are refused.
    PROXY_SECRET: optionalSecret,
    AI_PROVIDER: z.enum(['groq', 'gemini']).default('groq'),
    GROQ_API_KEY: z.string().optional(),
    GROQ_MODEL: z.string().optional(),
    GEMINI_API_KEY: z.string().optional(),
    GEMINI_MODEL: z.string().optional(),
    // How long to wait for one AI answer before trying the other provider or showing official figures.
    AI_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') return;
    // Production must be fully configured; failing here stops the process at startup.
    for (const key of ['DATABASE_URL', 'REDIS_URL', 'JWT_SECRET', 'REFRESH_TOKEN_SECRET', 'PROXY_SECRET']) {
      if (!env[key]) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' });
      }
    }
    if (!env.FRONTEND_URL.startsWith('https://')) {
      ctx.addIssue({ code: 'custom', path: ['FRONTEND_URL'], message: 'must be the https address of the website in production' });
    }
    if (env.TRUST_PROXY_HOPS === undefined) {
      ctx.addIssue({ code: 'custom', path: ['TRUST_PROXY_HOPS'], message: 'required in production (set to the number of proxies in front of the API)' });
    }
  });

/**
 * Parses and validates environment configuration.
 * Error messages list variable names only, never values, so secrets are not logged.
 */
export function loadEnv(source = process.env) {
  // Blank values (e.g. "KEY=" in .env) count as unset, so defaults and required checks apply.
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== undefined && value !== ''),
  );
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    const error = new Error(`Invalid environment configuration:\n  - ${problems.join('\n  - ')}`);
    error.name = 'EnvConfigError';
    throw error;
  }
  return Object.freeze(result.data);
}
