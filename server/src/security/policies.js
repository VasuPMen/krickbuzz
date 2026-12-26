import { ROLES } from './roles.js';
import { AppError } from '../utils/AppError.js';

/**
 * Reusable authorization policies. Services call these after loading a resource, so the
 * decision is made on the server from the database row, never from client-supplied IDs or roles.
 * They are pure functions: no I/O, easy to test exhaustively.
 */

/**
 * Account management (Phase 3 review decision).
 * - Only Super Admin manages accounts. The spec gives Super Admin, not Admin, authority over
 *   Admin accounts, and it assigns no account management to Admins. Admins therefore manage none.
 * - No one manages their own account, so a Super Admin cannot suspend or demote itself.
 * - A Super Admin does not manage another Super Admin. Peer changes are denied by default.
 */
export function canManageAccount(actor, target) {
  if (!actor?.id || !actor.role || !target?.id || !target.role) return false;
  if (actor.id === target.id) return false;
  if (actor.role !== ROLES.SUPER_ADMIN) return false;
  return target.role !== ROLES.SUPER_ADMIN;
}

/**
 * Scoring Operator accounts (Phase 5 decision). An Admin may create, view and manage only the
 * Scoring Operators it created. Admins cannot touch Admin, Super Admin or User accounts, and cannot
 * change any account's role. Super Admin oversight is a separate, read-only path.
 */
export function canManageOperator(actor, target) {
  if (!actor?.id || actor.role !== ROLES.ADMIN) return false;
  if (!target?.id || target.role !== ROLES.SCORING_OPERATOR) return false;
  return target.createdById === actor.id;
}

/**
 * Private resources (favourites, notifications, AI conversations, profile). The owner may act.
 * Super Admin may read for governance when `allowSuperAdminRead` is set. No one else may.
 */
export function canAccessOwned(actor, ownerId, { allowSuperAdminRead = false, write = false } = {}) {
  if (!actor?.id || !ownerId) return false;
  if (actor.id === ownerId) return true;
  return allowSuperAdminRead && !write && actor.role === ROLES.SUPER_ADMIN;
}

/**
 * Live match updates (Phase 8). Users may watch any match and Super Admin may monitor any match. An Admin is limited to the
 * matches it created, and a Scoring Operator to the match it is assigned to. Watching never allows scoring.
 */
export function canWatchMatch(actor, { createdById, operatorId }) {
  if (!actor?.id) return false;
  if (actor.role === ROLES.USER || actor.role === ROLES.SUPER_ADMIN) return true;
  if (actor.role === ROLES.ADMIN) return createdById === actor.id;
  if (actor.role === ROLES.SCORING_OPERATOR) return operatorId === actor.id;
  return false;
}

/** Throws 403 unless `canAccessOwned` allows the action. Use in services. */
export function assertCanAccessOwned(actor, ownerId, options) {
  if (!canAccessOwned(actor, ownerId, options)) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to access this resource');
  }
}

/** Throws 403 unless `canManageAccount` allows the action. */
export function assertCanManageAccount(actor, target) {
  if (!canManageAccount(actor, target)) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to manage this account');
  }
}
