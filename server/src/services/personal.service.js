import { AppError } from '../utils/AppError.js';
import { withReadRetry, runSafeTransaction } from '../repositories/connectionRetry.js';
import { toPublicUser } from './auth.service.js';
import { MATCH_CARD, PLAYER, TEAM, TOURNAMENT, matchCard } from './public.service.js';

const COLUMN = { TEAM: 'teamId', PLAYER: 'playerId', TOURNAMENT: 'tournamentId' };
const MODEL = { TEAM: 'team', PLAYER: 'player', TOURNAMENT: 'tournament' };
export const DEFAULT_PREFERENCES = Object.freeze({ matchStart: true, matchResult: true, favoriteTeam: true, favoritePlayer: true, liveRelevant: false });
const PREFERENCE_FIELDS = Object.fromEntries(Object.keys(DEFAULT_PREFERENCES).map((key) => [key, true]));

/**
 * A signed-in person's own data. Every query is limited to `actor.id`, which comes from the session. No method takes a user
 * id, so nobody can name someone else's record.
 */
export function createPersonalService({ prisma, audit }) {
  const db = withReadRetry(prisma);
  const notification = { id: true, type: true, title: true, body: true, matchId: true, readAt: true, createdAt: true };

  return {
    profile: async ({ actor }) => toPublicUser(await db.user.findUnique({ where: { id: actor.id } })),
    updateProfile: ({ actor, input, requestId }) => runSafeTransaction(prisma, async (tx) => {
      const before = await tx.user.findUnique({ where: { id: actor.id } });
      const row = await tx.user.update({ where: { id: actor.id }, data: { displayName: input.displayName } });
      await audit.record({
        actorId: actor.id, action: 'PROFILE_UPDATE', targetType: 'User', targetId: actor.id, result: 'SUCCESS', requestId,
        before: { displayName: before.displayName }, after: { displayName: row.displayName },
      }, tx);
      return toPublicUser(row);
    }),

    async notifications({ actor, query: { unread, page, pageSize } }) {
      const where = { userId: actor.id, ...(unread ? { readAt: null } : {}) };
      const [items, total, unreadCount] = await Promise.all([
        db.notification.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize, select: notification }),
        db.notification.count({ where }), db.notification.count({ where: { userId: actor.id, readAt: null } }),
      ]);
      return { items, page, pageSize, total, totalPages: Math.ceil(total / pageSize), unread: unreadCount };
    },
    /** Marks one notification read, or all of them without an id. Safe to repeat. */
    async markRead({ actor, id }) {
      if (id && !(await db.notification.findFirst({ where: { id, userId: actor.id } }))) throw new AppError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found');
      const { count } = await prisma.notification.updateMany({ where: { userId: actor.id, readAt: null, ...(id ? { id } : {}) }, data: { readAt: new Date() } });
      return { marked: count };
    },

    async favorites({ actor }) {
      const rows = await db.favorite.findMany({ where: { userId: actor.id }, orderBy: { createdAt: 'desc' }, include: { team: { select: TEAM }, player: { select: PLAYER }, tournament: { select: TOURNAMENT } } });
      return { items: rows.map((r) => ({ id: r.id, targetType: r.targetType, target: r[MODEL[r.targetType]] })) };
    },
    /** Follows a team, player or tournament. The database allows each only once. */
    async addFavorite({ actor, input: { targetType, targetId } }) {
      const hidden = targetType === 'TOURNAMENT' ? { status: { not: 'INACTIVE' } } : {};
      if (!(await db[MODEL[targetType]].findFirst({ where: { id: targetId, ...hidden } }))) throw new AppError(404, 'TARGET_NOT_FOUND', 'This cannot be followed because it was not found');
      const data = { userId: actor.id, targetType, [COLUMN[targetType]]: targetId };
      try {
        const row = await prisma.favorite.create({ data });
        return { id: row.id, targetType, targetId };
      } catch (error) {
        if (error?.code !== 'P2002') throw error;
        throw new AppError(409, 'ALREADY_FOLLOWING', 'You already follow this');
      }
    },
    async removeFavorite({ actor, id }) {
      const { count } = await prisma.favorite.deleteMany({ where: { id, userId: actor.id } });
      if (count === 0) throw new AppError(404, 'FAVORITE_NOT_FOUND', 'Favorite not found');
      return { removed: count };
    },
    /** Matches of everything this person follows: a team, a player's team, or a tournament. */
    async feed({ actor }) {
      const rows = await db.favorite.findMany({ where: { userId: actor.id }, include: { player: { select: { teamId: true } } } });
      const teams = [...new Set(rows.map((r) => r.teamId ?? r.player?.teamId).filter(Boolean))];
      const tournaments = rows.map((r) => r.tournamentId).filter(Boolean);
      if (teams.length + tournaments.length === 0) return { live: [], upcoming: [], completed: [] };
      const where = { OR: [{ teamAId: { in: teams } }, { teamBId: { in: teams } }, { tournamentId: { in: tournaments } }] };
      const get = async (status, direction) => (await db.match.findMany({ where: { ...where, status: { in: status } }, orderBy: { scheduledStart: direction }, take: 20, select: MATCH_CARD })).map(matchCard);
      const [live, upcoming, completed] = await Promise.all([get(['LIVE', 'INNINGS_BREAK'], 'asc'), get(['SCHEDULED', 'READY'], 'asc'), get(['COMPLETED', 'NO_RESULT', 'ABANDONED', 'CANCELLED'], 'desc')]);
      return { live, upcoming, completed };
    },

    /** Matches this person opened, newest first. */
    async history({ actor, query: { page, pageSize } }) {
      const where = { userId: actor.id };
      const [rows, total] = await Promise.all([
        db.watchedMatch.findMany({ where, orderBy: [{ watchedAt: 'desc' }, { matchId: 'asc' }], skip: (page - 1) * pageSize, take: pageSize, select: { watchedAt: true, match: { select: MATCH_CARD } } }),
        db.watchedMatch.count({ where }),
      ]);
      return { items: rows.map((r) => ({ watchedAt: r.watchedAt, match: matchCard(r.match) })), page, pageSize, total, totalPages: Math.ceil(total / pageSize) };
    },
    /** Opening a match again only moves it to the top. */
    async recordWatched({ actor, input: { matchId } }) {
      if (!(await db.match.findUnique({ where: { id: matchId }, select: { id: true } }))) throw new AppError(404, 'MATCH_NOT_FOUND', 'Match not found');
      const data = { userId: actor.id, matchId, watchedAt: new Date() };
      await prisma.watchedMatch.createMany({ data, skipDuplicates: true });
      await prisma.watchedMatch.updateMany({ where: { userId: actor.id, matchId }, data: { watchedAt: data.watchedAt } });
      return { matchId };
    },
    /** Removes one match from the history, or all of them without an id. Safe to repeat. */
    async clearHistory({ actor, matchId }) {
      const { count } = await prisma.watchedMatch.deleteMany({ where: { userId: actor.id, ...(matchId ? { matchId } : {}) } });
      return { removed: count };
    },

    preferences: async ({ actor }) => (await db.notificationPreference.findUnique({ where: { userId: actor.id }, select: PREFERENCE_FIELDS })) ?? DEFAULT_PREFERENCES,
    savePreferences: ({ actor, input }) => prisma.notificationPreference.upsert({ where: { userId: actor.id }, create: { userId: actor.id, ...input }, update: input, select: PREFERENCE_FIELDS }),
  };
}
