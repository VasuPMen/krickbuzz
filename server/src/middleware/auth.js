import { AppError } from '../utils/AppError.js';

const unauthenticated = () => new AppError(401, 'UNAUTHENTICATED', 'Authentication required');

/**
 * Verifies the Bearer access token and loads the live user from the database.
 * Role and status come from the database, never from the token.
 */
export function createAuthenticate({ authService, tokens }) {
  return async function authenticate(req, res, next) {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return next(unauthenticated());
    }

    let payload;
    try {
      payload = tokens.verifyAccessToken(header.slice('Bearer '.length));
    } catch {
      // Expired, malformed, wrong signature or wrong audience: all treated the same.
      return next(unauthenticated());
    }

    try {
      const user = await authService.resolveAccess({ userId: payload.sub, sessionId: payload.sid });
      if (!user) {
        return next(new AppError(401, 'SESSION_INVALID', 'Your session is no longer valid. Please sign in again.'));
      }
      req.user = { id: user.id, role: user.role, email: user.email };
      req.sessionId = payload.sid;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

/** Allows only the listed roles. Must run after authenticate. */
export function authorize(...allowedRoles) {
  return function authorizeRoles(req, res, next) {
    if (!req.user) return next(unauthenticated());
    if (!allowedRoles.includes(req.user.role)) {
      return next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action'));
    }
    return next();
  };
}

/**
 * Requires a custom header on state-changing cookie endpoints. Cross-site forms cannot set
 * custom headers without a CORS preflight, which the allow-list rejects. This is CSRF defence
 * for the refresh-token cookie.
 */
export function requireClientHeader(req, res, next) {
  if (req.headers['x-krikbuzz-client'] !== 'web') {
    return next(new AppError(403, 'CLIENT_HEADER_REQUIRED', 'Missing required client header'));
  }
  return next();
}
