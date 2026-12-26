import { randomUUID } from 'node:crypto';
import { AppError } from '../utils/AppError.js';
import { createPgRotate } from '../repositories/refreshRotation.js';
import { runSafeTransaction, withConnectionRetry } from '../repositories/connectionRetry.js';

const invalidCredentials = () =>
  new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect');
const invalidSession = (code = 'SESSION_INVALID') =>
  new AppError(401, code, 'Your session is no longer valid. Please sign in again.');
const suspended = () => new AppError(403, 'ACCOUNT_SUSPENDED', 'This account is suspended');

/**
 * Window in which the immediate predecessor of a live refresh token is treated as a double-submit
 * rather than theft. Timestamps come from the server clock, never from the client.
 */
export const REFRESH_GRACE_MS = 10_000;

/**
 * Registration response. The same body and status are returned whether the email is new or already
 * registered, so the response does not reveal which emails have accounts. No email verification
 * exists yet, so the response does not claim that an account was created.
 */
export const REGISTRATION_ACCEPTED = Object.freeze({
  status: 'accepted',
  message: 'Registration received. Sign in with your credentials to continue.',
});

/** Public view of a user. Never includes the password hash. */
export function toPublicUser(user) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    createdAt: user.createdAt,
  };
}

/**
 * Audit policy (Phase 3 review).
 * Database audit records, written in the same transaction as the change they describe:
 *   registration, login success, logout, refresh-token reuse (first detection per family),
 *   suspended-account denials, and Super Admin bootstrap. Failed registration (email already in use)
 *   is audited without storing the email.
 * Application log only (routine, high volume): successful refresh, SESSION_ROTATING losses,
 *   repeated presentation of an already-revoked family, logout with an unknown token.
 */
export function createAuthService({
  prisma,
  passwords,
  tokens,
  audit,
  logger,
  rotate = createPgRotate(prisma),
  now = () => new Date(),
  retry = {},
}) {
  const log = (fields, message) => logger?.info(fields, message);

  // Bounded retry for transient connection errors only (see connectionRetry.js).
  const connectionRetry = (operation, requestId) => withConnectionRetry(operation, {
    ...retry,
    onRetry: (event) => logger?.warn({ requestId, ...event }, 'database connection attempt failed'),
  });

  async function createSession(db, user) {
    const familyId = tokens.newFamilyId();
    const refreshToken = tokens.newRefreshToken();
    await db.refreshToken.create({
      data: {
        userId: user.id,
        familyId,
        tokenHash: tokens.hashRefreshToken(refreshToken),
        expiresAt: new Date(now().getTime() + tokens.refreshTtlMs),
      },
    });
    const accessToken = tokens.signAccessToken({ userId: user.id, role: user.role, sessionId: familyId });
    return { accessToken, refreshToken };
  }

  /**
   * Decides what happens to a presented token that is already revoked.
   * - Rotated token (has a successor link), within the grace window, successor still live in the
   *   same family: a double-submit. Retryable, no revocation.
   * - Anything else: replay or stale token. The whole family is revoked. An audit record is written
   *   only when this call actually revoked live tokens, so repeated presentations do not duplicate it.
   */
  async function handleRevokedToken(row, requestId) {
    const age = now().getTime() - row.revokedAt.getTime();
    if (row.replacedById && age <= REFRESH_GRACE_MS) {
      const successor = await prisma.refreshToken.findUnique({ where: { id: row.replacedById } });
      if (successor && successor.familyId === row.familyId && !successor.revokedAt) {
        log({ requestId }, 'refresh lost a rotation race within grace window');
        throw invalidSession('SESSION_ROTATING');
      }
    }

    const revokedNow = await prisma.$transaction(async (tx) => {
      const result = await tx.refreshToken.updateMany({
        where: { familyId: row.familyId, revokedAt: null },
        data: { revokedAt: now() },
      });
      if (result.count > 0) {
        await audit.record({
          actorId: row.userId, action: 'AUTH_REFRESH_REUSE', targetType: 'Session',
          targetId: row.familyId, result: 'DENIED', requestId,
          after: { reason: row.replacedById ? 'rotated_token_replayed' : 'revoked_token_presented', tokensRevoked: result.count },
        }, tx);
      }
      return result.count;
    });
    if (revokedNow === 0) log({ requestId }, 'revoked token presented; family already revoked');
    throw invalidSession('SESSION_REVOKED');
  }

  return {
    /**
     * Registration. Hashes the password on every request, so timing does not reveal whether an
     * email is registered. A new account and its audit record are created in one transaction.
     */
    async register({ email, password, displayName, requestId }) {
      const passwordHash = await passwords.hash(password);
      const existing = await prisma.user.findUnique({ where: { email } });
      if (existing) {
        await audit.record({
          action: 'AUTH_REGISTER', targetType: 'User', result: 'DENIED', requestId,
          after: { reason: 'email_unavailable' },
        });
        return REGISTRATION_ACCEPTED;
      }
      try {
        await prisma.$transaction(async (tx) => {
          const user = await tx.user.create({
            data: { email, passwordHash, displayName, role: 'USER' },
          });
          await audit.record({
            actorId: user.id, action: 'AUTH_REGISTER', targetType: 'User', targetId: user.id,
            result: 'SUCCESS', requestId,
          }, tx);
        });
      } catch (error) {
        // A concurrent registration for the same email loses the unique constraint. Same response.
        if (error?.code === 'P2002') {
          await audit.record({
            action: 'AUTH_REGISTER', targetType: 'User', result: 'DENIED', requestId,
            after: { reason: 'email_unavailable' },
          });
          return REGISTRATION_ACCEPTED;
        }
        throw error;
      }
      return REGISTRATION_ACCEPTED;
    },

    async login({ email, password, requestId }) {
      const user = await connectionRetry(() => prisma.user.findUnique({ where: { email } }), requestId);
      if (!user) {
        await passwords.verifyUnknownUser(password);
        await audit.record({
          action: 'AUTH_LOGIN', targetType: 'User', result: 'FAILURE', requestId,
          after: { reason: 'unknown_account' },
        });
        throw invalidCredentials();
      }

      const valid = await passwords.verify(password, user.passwordHash);
      if (!valid) {
        await audit.record({
          targetId: user.id, action: 'AUTH_LOGIN', targetType: 'User', result: 'FAILURE', requestId,
          after: { reason: 'bad_password' },
        });
        throw invalidCredentials();
      }

      // Password is checked before status, so suspension is revealed only to the account owner.
      if (user.status !== 'ACTIVE') {
        await audit.record({
          actorId: user.id, action: 'AUTH_LOGIN', targetType: 'User', targetId: user.id,
          result: 'DENIED', requestId, after: { reason: 'suspended' },
        });
        throw suspended();
      }

      // Session, last-login time and audit record commit together, or not at all. A lost connection is a 503, not a 500.
      // If the outcome is unknown, signing in again is safe: an unused session simply expires.
      const session = await runSafeTransaction(prisma, async (tx) => {
        const created = await createSession(tx, user);
        await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: now() } });
        await audit.record({
          actorId: user.id, action: 'AUTH_LOGIN', targetType: 'User', targetId: user.id,
          result: 'SUCCESS', requestId,
        }, tx);
        return created;
      }, {
        ...retry,
        onRetry: (event) => logger?.warn({ requestId, ...event }, 'database connection attempt failed'),
      });
      return { ...session, user: toPublicUser(user) };
    },

    /**
     * Rotates the refresh token in one atomic database call (krikbuzz_rotate_refresh_token).
     * Claim, successor insert and link either all commit or all roll back, so a failure cannot
     * leave the old token revoked without a successor. Exactly one successor exists per old token.
     */
    async refresh({ refreshToken, requestId }) {
      if (!refreshToken) throw invalidSession('REFRESH_REQUIRED');

      const row = await connectionRetry(
        () => prisma.refreshToken.findUnique({
          where: { tokenHash: tokens.hashRefreshToken(refreshToken) },
          include: { user: true },
        }),
        requestId,
      );
      if (!row) throw invalidSession('SESSION_INVALID');

      if (row.revokedAt) return handleRevokedToken(row, requestId);

      if (row.expiresAt <= now()) throw invalidSession('SESSION_EXPIRED');

      if (row.user.status !== 'ACTIVE') {
        await prisma.$transaction(async (tx) => {
          await tx.refreshToken.updateMany({
            where: { familyId: row.familyId, revokedAt: null },
            data: { revokedAt: now() },
          });
          await audit.record({
            actorId: row.userId, action: 'AUTH_REFRESH', targetType: 'User', targetId: row.userId,
            result: 'DENIED', requestId, after: { reason: 'suspended' },
          }, tx);
        });
        throw suspended();
      }

      // Built once: every retry attempt uses the same successor id, token hash, family and timestamps.
      // A retry after an attempt that committed finds the old token already rotated, and gets
      // SESSION_ROTATING through the grace logic. No second successor is ever created.
      const next = tokens.newRefreshToken();
      const rotation = {
        oldId: row.id,
        successorId: randomUUID(),
        userId: row.userId,
        familyId: row.familyId,
        tokenHash: tokens.hashRefreshToken(next),
        expiresAt: new Date(now().getTime() + tokens.refreshTtlMs),
        now: now(),
      };
      const rotated = await connectionRetry(() => rotate(rotation), requestId);

      if (!rotated) {
        // Another request rotated or revoked this token first. Classify from the current row.
        const fresh = await prisma.refreshToken.findUnique({ where: { id: row.id } });
        if (fresh?.revokedAt) return handleRevokedToken(fresh, requestId);
        throw invalidSession('SESSION_ROTATING');
      }

      const accessToken = tokens.signAccessToken({
        userId: row.userId, role: row.user.role, sessionId: row.familyId,
      });
      log({ requestId, userId: row.userId }, 'refresh rotated');
      return { accessToken, refreshToken: next, user: toPublicUser(row.user) };
    },

    async logout({ refreshToken, actorId = null, requestId }) {
      if (refreshToken) {
        const row = await prisma.refreshToken.findUnique({
          where: { tokenHash: tokens.hashRefreshToken(refreshToken) },
        });
        if (row) {
          await prisma.$transaction(async (tx) => {
            await tx.refreshToken.updateMany({
              where: { familyId: row.familyId, revokedAt: null },
              data: { revokedAt: now() },
            });
            await audit.record({
              actorId: row.userId, action: 'AUTH_LOGOUT', targetType: 'Session',
              targetId: row.familyId, result: 'SUCCESS', requestId,
            }, tx);
          });
          return;
        }
        log({ requestId }, 'logout with unknown refresh token');
      }
      // Unknown or missing token: logout still succeeds, so the response reveals nothing.
      if (actorId) {
        await audit.record({ actorId, action: 'AUTH_LOGOUT', targetType: 'User', targetId: actorId, result: 'SUCCESS', requestId });
      }
    },

    /**
     * Resolves a verified access token to a live user. The role comes from the database.
     * Missing identifiers are rejected explicitly: Prisma ignores undefined filters.
     */
    async resolveAccess({ userId, sessionId }) {
      if (typeof userId !== 'string' || typeof sessionId !== 'string') return null;
      // Read-only lookups on every request: bounded retry for transient connection errors is safe here.
      const user = await withConnectionRetry(() => prisma.user.findUnique({ where: { id: userId } }));
      if (!user || user.status !== 'ACTIVE') return null;
      const live = await withConnectionRetry(() => prisma.refreshToken.findFirst({
        where: { familyId: sessionId, userId, revokedAt: null, expiresAt: { gt: now() } },
      }));
      return live ? user : null;
    },
  };
}
