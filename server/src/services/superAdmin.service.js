import { AppError } from '../utils/AppError.js';
import { canManageAccount } from '../security/policies.js';
import { toPublicUser } from './auth.service.js';

/**
 * Super Admin platform management (Phase 4).
 * Every method is called only behind authenticate + authorize(SUPER_ADMIN) in the router.
 * Account changes are also checked here against canManageAccount, because that rule must hold
 * wherever the operation is reached from. Denied attempts are audited.
 * Every write is audited in the same transaction as the change, with before/after snapshots.
 * Snapshots never contain password hashes or tokens.
 */
export function createSuperAdminService({ prisma, passwords, audit, now = () => new Date() }) {
  const offset = ({ page, pageSize }) => ({ skip: (page - 1) * pageSize, take: pageSize });
  const pageInfo = ({ page, pageSize }, total) => ({
    page, pageSize, total, totalPages: Math.ceil(total / pageSize),
  });

  async function loadAccount(id) {
    const account = await prisma.user.findUnique({ where: { id } });
    if (!account) throw new AppError(404, 'USER_NOT_FOUND', 'Account not found');
    return account;
  }

  async function assertManageable(actor, target, action, requestId) {
    if (canManageAccount(actor, target)) return;
    const reason = target.id === actor.id ? 'self_management' : 'policy';
    await audit.record({
      actorId: actor.id, action, targetType: 'User', targetId: target.id,
      result: 'DENIED', requestId, after: { reason },
    });
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to manage this account');
  }

  return {
    /** Creates an Admin account. Only Super Admin can create Admins. */
    async createAdmin({ actor, input, requestId }) {
      const existing = await prisma.user.findUnique({ where: { email: input.email } });
      if (existing) throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      const passwordHash = await passwords.hash(input.password);
      let created;
      try {
        created = await prisma.$transaction(async (tx) => {
          const admin = await tx.user.create({
            data: {
              email: input.email, passwordHash, displayName: input.displayName,
              role: 'ADMIN', createdById: actor.id,
            },
          });
          await audit.record({
            actorId: actor.id, action: 'SUPER_ADMIN_CREATE_ADMIN', targetType: 'User', targetId: admin.id,
            result: 'SUCCESS', requestId, after: { role: 'ADMIN', status: admin.status },
          }, tx);
          return admin;
        });
      } catch (error) {
        if (error?.code === 'P2002') throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
        throw error;
      }
      return toPublicUser(created);
    },

    /**
     * Updates display name and/or status. Suspending revokes every live session of the account in the
     * same transaction, so the change takes effect for refresh and for access tokens (the access check
     * reads the refresh family). Reactivation does not restore revoked sessions; the user signs in again.
     */
    async updateAccount({ actor, targetId, input, requestId }) {
      const target = await loadAccount(targetId);
      // Name the attempted action before the policy check, so a denial records what was attempted.
      const intended = input.status === 'SUSPENDED' ? 'SUSPEND_ACCOUNT'
        : input.status === 'ACTIVE' ? 'REACTIVATE_ACCOUNT' : 'SUPER_ADMIN_UPDATE_ACCOUNT';
      await assertManageable(actor, target, intended, requestId);

      const data = {};
      if (input.displayName !== undefined) data.displayName = input.displayName;
      if (input.status !== undefined) data.status = input.status;
      const statusChanged = input.status !== undefined && input.status !== target.status;
      const action = statusChanged ? intended : 'SUPER_ADMIN_UPDATE_ACCOUNT';

      const updated = await prisma.$transaction(async (tx) => {
        const row = await tx.user.update({ where: { id: target.id }, data });
        let tokensRevoked = 0;
        if (statusChanged && input.status === 'SUSPENDED') {
          const result = await tx.refreshToken.updateMany({
            where: { userId: target.id, revokedAt: null },
            data: { revokedAt: now() },
          });
          tokensRevoked = result.count;
        }
        await audit.record({
          actorId: actor.id, action, targetType: 'User', targetId: target.id, result: 'SUCCESS', requestId,
          before: { status: target.status, displayName: target.displayName },
          after: { status: row.status, displayName: row.displayName, ...(tokensRevoked ? { tokensRevoked } : {}) },
        }, tx);
        return row;
      });
      return toPublicUser(updated);
    },

    /** Revokes every live session of an account without changing its status. */
    async revokeSessions({ actor, targetId, requestId }) {
      const target = await loadAccount(targetId);
      await assertManageable(actor, target, 'SUPER_ADMIN_REVOKE_SESSIONS', requestId);
      return prisma.$transaction(async (tx) => {
        const result = await tx.refreshToken.updateMany({
          where: { userId: target.id, revokedAt: null },
          data: { revokedAt: now() },
        });
        await audit.record({
          actorId: actor.id, action: 'SUPER_ADMIN_REVOKE_SESSIONS', targetType: 'User', targetId: target.id,
          result: 'SUCCESS', requestId, after: { tokensRevoked: result.count },
        }, tx);
        return { revoked: result.count };
      });
    },

    async listAccounts({ query }) {
      const where = {};
      if (query.role) where.role = query.role;
      if (query.status) where.status = query.status;
      if (query.search) where.OR = ['email', 'displayName'].map((field) => ({ [field]: { contains: query.search, mode: 'insensitive' } }));
      const [rows, total] = await Promise.all([
        prisma.user.findMany({ where, orderBy: { createdAt: 'desc' }, ...offset(query) }),
        prisma.user.count({ where }),
      ]);
      return { items: rows.map(toPublicUser), ...pageInfo(query, total) };
    },

    async overview() {
      const liveSessionsWhere = { revokedAt: null, expiresAt: { gt: now() } };
      const [admins, users, operators, suspended, liveSessions, tournaments, teams, players, matches] = await Promise.all([
        prisma.user.count({ where: { role: 'ADMIN' } }),
        prisma.user.count({ where: { role: 'USER' } }),
        prisma.user.count({ where: { role: 'SCORING_OPERATOR' } }),
        prisma.user.count({ where: { status: 'SUSPENDED' } }),
        prisma.refreshToken.count({ where: liveSessionsWhere }),
        prisma.tournament.count(),
        prisma.team.count(),
        prisma.player.count(),
        prisma.match.count(),
      ]);
      return {
        accounts: { admins, users, scoringOperators: operators, suspended },
        activeSessions: liveSessions,
        platform: { tournaments, teams, players, matches },
      };
    },

    async listTournaments({ query }) {
      return paged(prisma.tournament, query);
    },
    async listTeams({ query }) {
      return paged(prisma.team, query);
    },
    async listPlayers({ query }) {
      return paged(prisma.player, query);
    },
    async listMatches({ query }) {
      return paged(prisma.match, query);
    },

    /** Scoring operators with the number of matches they are currently assigned to. */
    async listOperators({ query }) {
      const [rows, total] = await Promise.all([
        prisma.user.findMany({ where: { role: 'SCORING_OPERATOR' }, orderBy: { createdAt: 'desc' }, ...offset(query) }),
        prisma.user.count({ where: { role: 'SCORING_OPERATOR' } }),
      ]);
      const items = [];
      for (const operator of rows) {
        const activeAssignments = await prisma.matchAssignment.count({ where: { operatorId: operator.id, active: true } });
        items.push({ ...toPublicUser(operator), activeAssignments });
      }
      return { items, ...pageInfo(query, total) };
    },

    async listAuditLogs({ query }) {
      const where = {};
      if (query.action) where.action = query.action;
      if (query.result) where.result = query.result;
      const [rows, total] = await Promise.all([
        prisma.auditLog.findMany({ where, orderBy: { createdAt: 'desc' }, ...offset(query) }),
        prisma.auditLog.count({ where }),
      ]);
      return { items: rows, ...pageInfo(query, total) };
    },

    async listConfiguration() {
      const rows = await prisma.platformConfiguration.findMany({ orderBy: { key: 'asc' } });
      return { items: rows };
    },

    async getConfiguration({ key }) {
      const row = await prisma.platformConfiguration.findUnique({ where: { key } });
      if (!row) throw new AppError(404, 'CONFIG_NOT_FOUND', 'Configuration key not found');
      return row;
    },

    /** Creates or replaces one configuration value. The previous value is kept in the audit record. */
    async setConfiguration({ actor, key, value, requestId }) {
      const existing = await prisma.platformConfiguration.findUnique({ where: { key } });
      return prisma.$transaction(async (tx) => {
        const saved = existing
          ? await tx.platformConfiguration.update({ where: { key }, data: { value, updatedById: actor.id } })
          : await tx.platformConfiguration.create({ data: { key, value, updatedById: actor.id } });
        await audit.record({
          actorId: actor.id, action: 'SUPER_ADMIN_SET_CONFIG', targetType: 'PlatformConfiguration', targetId: key,
          result: 'SUCCESS', requestId,
          ...(existing ? { before: { value: existing.value } } : {}),
          after: { value },
        }, tx);
        return saved;
      });
    },
  };

  async function paged(model, query) {
    const [rows, total] = await Promise.all([
      model.findMany({ orderBy: { createdAt: 'desc' }, ...offset(query) }),
      model.count(),
    ]);
    return { items: rows, ...pageInfo(query, total) };
  }
}
