import { createPasswordService } from './password.js';
import { createTokenService } from './tokens.js';
import { createAuditService } from '../services/audit.service.js';
import { createAuthService } from '../services/auth.service.js';

/**
 * Builds the authentication module. Returns null when required secrets or a database are
 * missing, so the API still starts for health checks and the routes answer 503.
 */
export function buildAuth({ config, prisma, logger }) {
  if (!prisma || !config.JWT_SECRET || !config.REFRESH_TOKEN_SECRET) {
    logger?.warn('authentication disabled: database or JWT/refresh secrets not configured');
    return null;
  }
  const passwords = createPasswordService({ rounds: config.BCRYPT_ROUNDS ?? 12 });
  const tokens = createTokenService({
    jwtSecret: config.JWT_SECRET,
    refreshSecret: config.REFRESH_TOKEN_SECRET,
    accessTtl: config.JWT_EXPIRES_IN,
    refreshTtl: config.REFRESH_TOKEN_EXPIRES_IN,
  });
  const audit = createAuditService(prisma);
  const service = createAuthService({ prisma, passwords, tokens, audit, logger });
  return { service, tokens, passwords, audit };
}
