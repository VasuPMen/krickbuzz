import { Router } from 'express';
import { createAuthController } from '../controllers/auth.controller.js';
import { createAuthenticate, requireClientHeader } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

/**
 * Auth routes. `auth` is null when JWT or refresh secrets are not configured;
 * the routes then answer 503 instead of pretending to work.
 */
export function createAuthRouter({ auth, config }) {
  const router = Router();
  const controller = createAuthController({ auth, config });
  const authLimiter = createRateLimiter({ max: config.AUTH_RATE_LIMIT_MAX ?? 20 });
  // Without auth configured, router.use(requireConfigured) above already answers 503 first.
  const authenticate = auth
    ? createAuthenticate({ authService: auth.service, tokens: auth.tokens })
    : (req, res, next) => next();

  router.use(controller.requireConfigured);

  router.post('/register', authLimiter, controller.register);
  router.post('/login', authLimiter, controller.login);
  router.post('/refresh', authLimiter, requireClientHeader, controller.refresh);
  router.post('/logout', requireClientHeader, controller.logout);
  router.get('/me', authenticate, controller.me);

  return router;
}
