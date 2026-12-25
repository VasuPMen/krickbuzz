import { loginSchema, registerSchema } from '../validators/auth.validators.js';
import { AppError } from '../utils/AppError.js';

export const REFRESH_COOKIE = 'kb_refresh';
export const REFRESH_PATH = '/api/auth';

/** Builds the controller. `auth` is null when authentication is not configured. */
export function createAuthController({ auth, config }) {
  const isProduction = config.NODE_ENV === 'production';

  const cookieOptions = () => ({
    httpOnly: true,
    secure: isProduction,
    // Production frontend and API are on different domains, so cross-site cookies need SameSite=None.
    sameSite: isProduction ? 'none' : 'lax',
    path: REFRESH_PATH,
    maxAge: auth.tokens.refreshTtlMs,
  });

  const clearOptions = () => {
    const { maxAge, ...rest } = cookieOptions();
    return rest;
  };

  const requireConfigured = (req, res, next) => {
    if (!auth) return next(new AppError(503, 'AUTH_NOT_CONFIGURED', 'Authentication is not configured'));
    return next();
  };

  return {
    requireConfigured,

    async register(req, res) {
      const input = registerSchema.parse(req.body);
      // Same status and body for new and existing emails (see REGISTRATION_ACCEPTED).
      const result = await auth.service.register({ ...input, requestId: req.id });
      res.status(202).json(result);
    },

    async login(req, res) {
      const input = loginSchema.parse(req.body);
      const { accessToken, refreshToken, user } = await auth.service.login({ ...input, requestId: req.id });
      res.cookie(REFRESH_COOKIE, refreshToken, cookieOptions());
      res.status(200).json({ accessToken, user });
    },

    async refresh(req, res) {
      const refreshToken = req.cookies?.[REFRESH_COOKIE];
      try {
        const result = await auth.service.refresh({ refreshToken, requestId: req.id });
        res.cookie(REFRESH_COOKIE, result.refreshToken, cookieOptions());
        res.status(200).json({ accessToken: result.accessToken, user: result.user });
      } catch (error) {
        // Clear the cookie for real failures. A lost race keeps it, because the winning request
        // has just set a new cookie that the browser must keep.
        // Retryable outcomes keep the cookie: the session itself has not been judged invalid.
        if (error?.code !== 'SESSION_ROTATING' && error?.code !== 'DATABASE_UNAVAILABLE') {
          res.clearCookie(REFRESH_COOKIE, clearOptions());
        }
        throw error;
      }
    },

    async logout(req, res) {
      await auth.service.logout({
        refreshToken: req.cookies?.[REFRESH_COOKIE],
        actorId: req.user?.id ?? null,
        requestId: req.id,
      });
      res.clearCookie(REFRESH_COOKIE, clearOptions());
      res.status(204).end();
    },

    me(req, res) {
      res.status(200).json({ user: req.user });
    },
  };
}
