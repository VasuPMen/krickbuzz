import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const ISSUER = 'krikbuzz-api';
const AUDIENCE = 'krikbuzz-web';
const ALGORITHM = 'HS256';

/** Parses "15m", "7d", "3600s" or "2h" into milliseconds. */
export function parseDurationMs(value) {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) throw new Error(`Unsupported duration format: ${value}`);
  const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Number(match[1]) * units[match[2]];
}

/**
 * Access tokens are short-lived JWTs. The session id (sid) is the refresh-token family,
 * so revoking a family also rejects its access tokens on the next request.
 */
export function createTokenService({ jwtSecret, refreshSecret, accessTtl, refreshTtl }) {
  const refreshTtlMs = parseDurationMs(refreshTtl);

  return {
    refreshTtlMs,

    signAccessToken({ userId, role, sessionId }) {
      return jwt.sign({ role, sid: sessionId }, jwtSecret, {
        algorithm: ALGORITHM,
        subject: userId,
        issuer: ISSUER,
        audience: AUDIENCE,
        expiresIn: accessTtl,
      });
    },

    verifyAccessToken(token) {
      // Algorithms are pinned so a token cannot switch to "none" or another algorithm.
      return jwt.verify(token, jwtSecret, {
        algorithms: [ALGORITHM],
        issuer: ISSUER,
        audience: AUDIENCE,
      });
    },

    /** Opaque random refresh token. Only its keyed hash is stored. */
    newRefreshToken() {
      return crypto.randomBytes(48).toString('base64url');
    },

    hashRefreshToken(token) {
      return crypto.createHmac('sha256', refreshSecret).update(token).digest('hex');
    },

    newFamilyId() {
      return crypto.randomUUID();
    },
  };
}
