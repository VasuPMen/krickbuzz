import { AppError } from '../utils/AppError.js';
import { canManageOperator } from '../security/policies.js';
import { runSafeTransaction, withReadRetry } from '../repositories/connectionRetry.js';

const publicOperator = (user) => ({
  id: user.id, email: user.email, displayName: user.displayName, role: user.role, status: user.status,
  createdAt: user.createdAt,
});

/**
 * Admin cricket operations (Phase 5).
 *
 * Ownership rules (decision recorded in the Phase 5 report):
 * - Owned by the creating Admin: tournaments and their status, tournament team entries, squads,
 *   fixtures (matches), playing XI, toss, and operator assignment.
 * - Shared master data, maintainable by any Admin: teams, players, venues.
 * Denied ownership attempts are audited. Ownership is checked on the loaded row, never on client input.
 *
 * Every write runs in one transaction with its audit record.
 */
/** Server-side bound for waiting on a match or operator row lock. Transaction-local; see boundLockWait. */
export const LOCK_WAIT_MS = 2000;
/**
 * Only PostgreSQL 55P03 (lock_timeout) reported by Prisma as a raw-query failure (P2010, SQLSTATE in meta.code).
 * It is checked at the lock statement only; see lockMatch and lockOperator.
 */
const isLockWaitTimeout = (error) => error?.code === 'P2010' && error?.meta?.code === '55P03';

export function createAdminOpsService({ prisma, audit, passwords, now = () => new Date(), onRetry }) {
  // Every write goes through the safe transaction wrapper: retried only before the body starts (see connectionRetry.js).
  const safeTx = (body) => runSafeTransaction(prisma, body, { onRetry });
  // Reads retry transient connection errors (see withReadRetry). Writes go through safeTx only.
  const db = withReadRetry(prisma, { onRetry });
  const offset = ({ page, pageSize }) => ({ skip: (page - 1) * pageSize, take: pageSize });
  const pageInfo = ({ page, pageSize }, total) => ({ page, pageSize, total, totalPages: Math.ceil(total / pageSize) });
  const notFound = (code, message) => new AppError(404, code, message);
  const invalid = (code, message) => new AppError(422, code, message);
  const conflict = (code, message) => new AppError(409, code, message);

  /**
   * Bounded wait for row locks. Set first in every transaction that locks, transaction-local (SET LOCAL), so it
   * never leaks to other requests on a pooled connection. Prisma's interactive timeout is NOT changed.
   */
  const boundLockWait = (tx) => tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_WAIT_MS}ms'`);
  /**
   * Match row lock, taken first in every transaction that changes a match, so such changes run one at a time per
   * match. Lock order everywhere is match, then operator. A 55P03 (lock_timeout) raised by THIS statement means the lock was not acquired and the
   * statement wrote nothing. Callers call this before any domain write, so the transaction body is aborted with
   * no change; Prisma then rolls the transaction back. Any other error keeps its existing handling.
   */
  const lockMatch = async (tx, matchId) => {
    try {
      await tx.$queryRaw`SELECT id FROM "Match" WHERE id = ${matchId} FOR UPDATE`;
    } catch (error) {
      if (isLockWaitTimeout(error)) throw new AppError(409, 'MATCH_BUSY', 'The match is being changed by another request. Try again shortly.');
      throw error;
    }
  };
  const operatorBusy = () => conflict('OPERATOR_BUSY', 'The operator is being changed by another request. Try again shortly.');
  /** Runs one row-lock statement; only that statement's own 55P03 becomes the given 409. Callers lock before writing. */
  const lockOr = async (statement, busy) => {
    try {
      await statement();
    } catch (error) {
      if (isLockWaitTimeout(error)) throw busy();
      throw error;
    }
  };
  /** Share lock on an operator, so a deactivation cannot commit between an eligibility check and an assignment or READY. */
  const lockOperator = (tx, operatorId) => lockOr(() => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${operatorId} FOR SHARE`, operatorBusy);
  const lockOperatorForUpdate = (tx, operatorId) => lockOr(() => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${operatorId} FOR UPDATE`, operatorBusy);

  // Squad, player and tournament-entry locks. The side that relies on a row staying as it is takes FOR SHARE; the side
  // that removes or changes it takes FOR UPDATE. This closes the gap between a check and the write that depends on it.
  const rowBusy = () => conflict('RESOURCE_BUSY', 'This record is being changed by another request. Try again shortly.');
  const lockSquad = (tx, id) => lockOr(() => tx.$queryRaw`SELECT id FROM "Squad" WHERE id = ${id} FOR SHARE`, rowBusy);
  const lockSquadForUpdate = (tx, id) => lockOr(() => tx.$queryRaw`SELECT id FROM "Squad" WHERE id = ${id} FOR UPDATE`, rowBusy);
  const lockPlayer = (tx, id) => lockOr(() => tx.$queryRaw`SELECT id FROM "Player" WHERE id = ${id} FOR SHARE`, rowBusy);
  const lockPlayerForUpdate = (tx, id) => lockOr(() => tx.$queryRaw`SELECT id FROM "Player" WHERE id = ${id} FOR UPDATE`, rowBusy);
  const lockEntry = (tx, tournamentId, teamId) => lockOr(() => tx.$queryRaw`SELECT "teamId" FROM "TournamentTeam" WHERE "tournamentId" = ${tournamentId} AND "teamId" = ${teamId} FOR SHARE`, rowBusy);
  const lockEntryForUpdate = (tx, tournamentId, teamId) => lockOr(() => tx.$queryRaw`SELECT "teamId" FROM "TournamentTeam" WHERE "tournamentId" = ${tournamentId} AND "teamId" = ${teamId} FOR UPDATE`, rowBusy);

  /** Reports a unique violation on the named model as a 409. Violations on any other model stay unmapped. */
  const uniqueOr = async (model, code, message, run) => {
    try {
      return await run();
    } catch (error) {
      if (error?.code === 'P2002' && error.meta?.modelName === model) throw conflict(code, message);
      throw error;
    }
  };
  /** Only the active-assignment index (unique matchId WHERE active). Other P2002 errors stay unmapped. */
  const isActiveAssignmentConflict = (error) => error?.code === "P2002"
    && error.meta?.modelName === "MatchAssignment"
    && Array.isArray(error.meta?.target) && error.meta.target.includes("matchId");

  // Matches that still need an operator. Finished matches keep their assignment row but are not workload.
  const OPEN_MATCH = ['SCHEDULED', 'READY', 'LIVE', 'INNINGS_BREAK'];
  /**
   * Adds workload and availability to operator records. Availability is derived, never stored, so it cannot go stale:
   * UNAVAILABLE (account not active), ASSIGNED (at least one open match) or AVAILABLE.
   */
  async function withWorkload(operators) {
    if (operators.length === 0) return [];
    const assignments = await db.matchAssignment.findMany({ where: { active: true, operatorId: { in: operators.map((o) => o.id) } } });
    const open = assignments.length === 0 ? [] : await db.match.findMany({
      where: { id: { in: assignments.map((a) => a.matchId) }, status: { in: OPEN_MATCH } },
    });
    const openIds = new Set(open.map((m) => m.id));
    return operators.map((operator) => {
      const openAssignments = assignments.filter((a) => a.operatorId === operator.id && openIds.has(a.matchId)).length;
      const availability = operator.status !== 'ACTIVE' ? 'UNAVAILABLE' : openAssignments > 0 ? 'ASSIGNED' : 'AVAILABLE';
      return { ...publicOperator(operator), openAssignments, availability };
    });
  }

  /** Puts a READY match back to SCHEDULED inside the caller's transaction. The caller holds the match lock. */
  async function resetReady(tx, match, actor, reason) {
    if (match.status !== 'READY') return;
    await tx.match.update({ where: { id: match.id }, data: { status: 'SCHEDULED' } });
    await tx.matchStatusHistory.create({
      data: { matchId: match.id, fromStatus: 'READY', toStatus: 'SCHEDULED', changedById: actor.id, reason },
    });
  }

  async function assertOwner(actor, owned, targetType, action, requestId) {
    if (owned.createdById === actor.id) return;
    await audit.record({
      actorId: actor.id, action, targetType, targetId: owned.id, result: 'DENIED', requestId,
      after: { reason: 'not_owner' },
    });
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to change this resource');
  }

  async function loadTournament(id) {
    const row = await db.tournament.findUnique({ where: { id } });
    if (!row) throw notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
    return row;
  }
  async function loadMatch(id) {
    const row = await db.match.findUnique({ where: { id } });
    if (!row) throw notFound('MATCH_NOT_FOUND', 'Match not found');
    return row;
  }

  /** Reads the match through the transaction client, so the value is the one the write is based on. */
  async function loadMatchIn(tx, id) {
    const row = await tx.match.findUnique({ where: { id } });
    if (!row) throw notFound('MATCH_NOT_FOUND', 'Match not found');
    return row;
  }
  async function loadTeam(id) {
    const row = await db.team.findUnique({ where: { id } });
    if (!row) throw notFound('TEAM_NOT_FOUND', 'Team not found');
    return row;
  }
  async function loadSquad(id) {
    const row = await db.squad.findUnique({ where: { id } });
    if (!row) throw notFound('SQUAD_NOT_FOUND', 'Squad not found');
    return row;
  }

  const MATCH_EDITABLE = ['SCHEDULED', 'READY'];

  /** Readiness checks (Phase 5 section 5.7 and Phase 7 section 7.2). */
  async function computeReadiness(client, match, { lock = false } = {}) {
    const [xiA, xiB, toss, assignment] = await Promise.all([
      client.playingXIEntry.count({ where: { matchId: match.id, teamId: match.teamAId } }),
      client.playingXIEntry.count({ where: { matchId: match.id, teamId: match.teamBId } }),
      client.toss.findUnique({ where: { matchId: match.id } }),
      client.matchAssignment.findFirst({ where: { matchId: match.id, active: true } }),
    ]);
    if (lock && assignment) await lockOperator(client, assignment.operatorId);
    const operator = assignment ? await client.user.findUnique({ where: { id: assignment.operatorId } }) : null;
    const checks = {
      playingXITeamA: xiA === 11,
      playingXITeamB: xiB === 11,
      tossRecorded: Boolean(toss),
      operatorAssigned: Boolean(assignment),
      operatorEligible: Boolean(operator && operator.role === 'SCORING_OPERATOR' && operator.status === 'ACTIVE'),
      statusAllowsReady: MATCH_EDITABLE.includes(match.status),
    };
    return { ready: Object.values(checks).every(Boolean), checks };
  }

  return {
    // ---- Tournaments -------------------------------------------------------------------------

    async createTournament({ actor, input, requestId }) {
      const duplicate = await db.tournament.findFirst({ where: { name: input.name, format: input.format } });
      if (duplicate) throw conflict('TOURNAMENT_EXISTS', 'A tournament with this name and format already exists');
      return uniqueOr('Tournament', 'TOURNAMENT_EXISTS', 'A tournament with this name and format already exists', () => safeTx(async (tx) => {
        const row = await tx.tournament.create({
          data: { name: input.name, format: input.format, startDate: input.startDate, endDate: input.endDate,
            description: input.description ?? null, createdById: actor.id },
        });
        await audit.record({
          actorId: actor.id, action: 'TOURNAMENT_CREATE', targetType: 'Tournament', targetId: row.id,
          result: 'SUCCESS', requestId, after: { name: row.name, format: row.format, status: row.status },
        }, tx);
        return row;
      }));
    },

    async updateTournament({ actor, id, input, requestId }) {
      const row = await loadTournament(id);
      await assertOwner(actor, row, 'Tournament', 'TOURNAMENT_UPDATE', requestId);
      const data = { ...input };
      const effectiveStart = data.startDate ?? row.startDate;
      const effectiveEnd = data.endDate ?? row.endDate;
      if (effectiveEnd < effectiveStart) throw invalid('INVALID_DATES', 'endDate must not be before startDate');
      return uniqueOr('Tournament', 'TOURNAMENT_EXISTS', 'A tournament with this name and format already exists', () => safeTx(async (tx) => {
        const updated = await tx.tournament.update({ where: { id }, data });
        await audit.record({
          actorId: actor.id, action: 'TOURNAMENT_UPDATE', targetType: 'Tournament', targetId: id, result: 'SUCCESS',
          requestId, before: { name: row.name, description: row.description, startDate: row.startDate, endDate: row.endDate },
          after: { name: updated.name, description: updated.description, startDate: updated.startDate, endDate: updated.endDate },
        }, tx);
        return updated;
      }));
    },

    async setTournamentStatus({ actor, id, status, requestId }) {
      const row = await loadTournament(id);
      await assertOwner(actor, row, 'Tournament', 'TOURNAMENT_STATUS', requestId);
      return safeTx(async (tx) => {
        const updated = await tx.tournament.update({ where: { id }, data: { status } });
        await audit.record({
          actorId: actor.id, action: 'TOURNAMENT_STATUS', targetType: 'Tournament', targetId: id, result: 'SUCCESS',
          requestId, before: { status: row.status }, after: { status },
        }, tx);
        return updated;
      });
    },

    /** Owned read: a non-owner gets 404, so the existence of another Admin's tournament is not revealed. */
    async getTournament({ actor, id }) {
      const tournament = await loadTournament(id);
      if (tournament.createdById !== actor.id) throw notFound('TOURNAMENT_NOT_FOUND', 'Tournament not found');
      const teams = await db.tournamentTeam.findMany({ where: { tournamentId: id } });
      return { ...tournament, teamIds: teams.map((t) => t.teamId) };
    },

    listTournaments({ actor, query }) {
      return paged(db.tournament, query, { createdById: actor.id });
    },

    // ---- Scoring Operator accounts (scoped to the creating Admin) ----------------------------------

    async createOperator({ actor, input, requestId }) {
      const existing = await db.user.findUnique({ where: { email: input.email } });
      if (existing) throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      const passwordHash = await passwords.hash(input.password);
      let created;
      try {
        created = await safeTx(async (tx) => {
          const operator = await tx.user.create({
            data: { email: input.email, passwordHash, displayName: input.displayName, role: 'SCORING_OPERATOR', createdById: actor.id },
          });
          await audit.record({
            actorId: actor.id, action: 'OPERATOR_CREATE', targetType: 'User', targetId: operator.id, result: 'SUCCESS',
            requestId, after: { role: 'SCORING_OPERATOR', status: operator.status },
          }, tx);
          return operator;
        });
      } catch (error) {
        if (error?.code === 'P2002') throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
        throw error;
      }
      return publicOperator(created);
    },

    /** Operators in this Admin's scope only. Returns public fields, never hashes or tokens. */
    async listOperators({ actor, query }) {
      const where = { role: 'SCORING_OPERATOR', createdById: actor.id };
      const [rows, total] = await Promise.all([
        db.user.findMany({ where, orderBy: { createdAt: 'desc' }, ...offset(query) }),
        db.user.count({ where }),
      ]);
      return { items: await withWorkload(rows), ...pageInfo(query, total) };
    },

    async getOperator({ actor, id }) {
      const operator = await db.user.findUnique({ where: { id } });
      if (!operator || !canManageOperator(actor, operator)) throw notFound('OPERATOR_NOT_FOUND', 'Operator not found');
      return (await withWorkload([operator]))[0];
    },

    /**
     * Activates, deactivates or renames an operator in scope. Suspending also revokes the operator's
     * sessions and moves their READY matches back to SCHEDULED, all in the same transaction, so a match is
     * never READY with a suspended operator. The assignment rows are kept.
     *
     * Lock order is match, then operator, as in assignment and mark-ready. A match that became READY after its row
     * could be locked in that order makes the request fail with OPERATOR_BUSY instead of risking a deadlock.
     */
    async updateOperator({ actor, id, input, requestId }) {
      const operator = await db.user.findUnique({ where: { id } });
      if (!operator || !canManageOperator(actor, operator)) {
        await audit.record({
          actorId: actor.id, action: 'OPERATOR_UPDATE', targetType: 'User', targetId: id, result: 'DENIED', requestId,
          after: { reason: 'out_of_scope' },
        });
        throw notFound('OPERATOR_NOT_FOUND', 'Operator not found');
      }
      const data = {};
      if (input.displayName !== undefined) data.displayName = input.displayName;
      if (input.status !== undefined) data.status = input.status;
      const updated = await safeTx(async (tx) => {
        const activeMatchIds = async () => (await tx.matchAssignment.findMany({ where: { operatorId: id, active: true } })).map((a) => a.matchId);
        await boundLockWait(tx);
        const lockedMatches = new Set();
        if (input.status === 'SUSPENDED') {
          for (const matchId of (await activeMatchIds()).sort()) {
            await lockMatch(tx, matchId);
            lockedMatches.add(matchId);
          }
        }
        await lockOperatorForUpdate(tx, id);
        const current = await tx.user.findUnique({ where: { id } });
        const statusChanged = input.status !== undefined && input.status !== current.status;
        const suspending = statusChanged && input.status === 'SUSPENDED';
        const action = !statusChanged ? 'OPERATOR_UPDATE' : suspending ? 'OPERATOR_DEACTIVATE' : 'OPERATOR_ACTIVATE';
        const matchesUnreadied = [];
        if (suspending) {
          const ready = await tx.match.findMany({ where: { id: { in: await activeMatchIds() }, status: 'READY' } });
          if (ready.some((m) => !lockedMatches.has(m.id))) throw operatorBusy();
          for (const match of ready) {
            await resetReady(tx, match, actor, 'operator suspended');
            matchesUnreadied.push(match.id);
          }
        }
        const row = await tx.user.update({ where: { id }, data });
        let tokensRevoked = 0;
        if (suspending) {
          const result = await tx.refreshToken.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: now() } });
          tokensRevoked = result.count;
        }
        await audit.record({
          actorId: actor.id, action, targetType: 'User', targetId: id, result: 'SUCCESS', requestId,
          before: { status: current.status, displayName: current.displayName },
          after: {
            status: row.status, displayName: row.displayName, ...(tokensRevoked ? { tokensRevoked } : {}),
            ...(matchesUnreadied.length ? { matchesUnreadied } : {}),
          },
        }, tx);
        return row;
      });
      return publicOperator(updated);
    },

    async addTournamentTeam({ actor, tournamentId, teamId, requestId }) {
      const tournament = await loadTournament(tournamentId);
      await assertOwner(actor, tournament, 'Tournament', 'TOURNAMENT_ADD_TEAM', requestId);
      await loadTeam(teamId);
      if (tournament.status === 'COMPLETED') throw invalid('TOURNAMENT_COMPLETED', 'Teams cannot be added to a completed tournament');
      const existing = await db.tournamentTeam.findFirst({ where: { tournamentId, teamId } });
      if (existing) throw conflict('TEAM_ALREADY_IN_TOURNAMENT', 'This team is already in the tournament');
      return uniqueOr('TournamentTeam', 'TEAM_ALREADY_IN_TOURNAMENT', 'This team is already in the tournament', () => safeTx(async (tx) => {
        const row = await tx.tournamentTeam.create({ data: { tournamentId, teamId } });
        await audit.record({
          actorId: actor.id, action: 'TOURNAMENT_ADD_TEAM', targetType: 'Tournament', targetId: tournamentId,
          result: 'SUCCESS', requestId, after: { teamId },
        }, tx);
        return row;
      }));
    },

    async removeTournamentTeam({ actor, tournamentId, teamId, requestId }) {
      const tournament = await loadTournament(tournamentId);
      await assertOwner(actor, tournament, 'Tournament', 'TOURNAMENT_REMOVE_TEAM', requestId);
      return safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockEntryForUpdate(tx, tournamentId, teamId);
        const squads = await tx.squad.count({ where: { tournamentId, teamId } });
        const fixtures = await tx.match.count({ where: { tournamentId, OR: [{ teamAId: teamId }, { teamBId: teamId }] } });
        if (squads > 0 || fixtures > 0) {
          throw conflict('TEAM_IN_USE', 'Remove the team from its squad and fixtures before removing it from the tournament');
        }
        const result = await tx.tournamentTeam.deleteMany({ where: { tournamentId, teamId } });
        await audit.record({
          actorId: actor.id, action: 'TOURNAMENT_REMOVE_TEAM', targetType: 'Tournament', targetId: tournamentId,
          result: 'SUCCESS', requestId, before: { teamId }, after: { removed: result.count },
        }, tx);
        return { removed: result.count };
      });
    },

    // ---- Shared master data: teams, players, venues ----------------------------------------------

    async createTeam({ actor, input, requestId }) {
      const duplicate = await db.team.findFirst({ where: { name: input.name } });
      if (duplicate) throw conflict('TEAM_EXISTS', 'A team with this name already exists');
      return uniqueOr('Team', 'TEAM_EXISTS', 'A team with this name already exists', () => safeTx(async (tx) => {
        const row = await tx.team.create({ data: { ...input } });
        await audit.record({
          actorId: actor.id, action: 'TEAM_CREATE', targetType: 'Team', targetId: row.id, result: 'SUCCESS',
          requestId, after: { name: row.name, countryCode: row.countryCode },
        }, tx);
        return row;
      }));
    },

    async updateTeam({ actor, id, input, requestId }) {
      const row = await loadTeam(id);
      if (input.name && input.name !== row.name && await db.team.findFirst({ where: { name: input.name } })) {
        throw conflict('TEAM_EXISTS', 'A team with this name already exists');
      }
      return uniqueOr('Team', 'TEAM_EXISTS', 'A team with this name already exists', () => safeTx(async (tx) => {
        const updated = await tx.team.update({ where: { id }, data: input });
        await audit.record({
          actorId: actor.id, action: 'TEAM_UPDATE', targetType: 'Team', targetId: id, result: 'SUCCESS', requestId,
          before: { name: row.name, logoUrl: row.logoUrl }, after: { name: updated.name, logoUrl: updated.logoUrl },
        }, tx);
        return updated;
      }));
    },

    getTeam({ id }) {
      return loadTeam(id);
    },

    listTeams({ query }) {
      return paged(db.team, query);
    },

    async createPlayer({ actor, input, requestId }) {
      if (input.teamId) await loadTeam(input.teamId);
      return safeTx(async (tx) => {
        const row = await tx.player.create({ data: { ...input } });
        await audit.record({
          actorId: actor.id, action: 'PLAYER_CREATE', targetType: 'Player', targetId: row.id, result: 'SUCCESS',
          requestId, after: { fullName: row.fullName, role: row.role, teamId: row.teamId },
        }, tx);
        return row;
      });
    },

    async updatePlayer({ actor, id, input, requestId }) {
      const row = await db.player.findUnique({ where: { id } });
      if (!row) throw notFound('PLAYER_NOT_FOUND', 'Player not found');
      if (input.teamId !== undefined && input.teamId !== null) await loadTeam(input.teamId);
      return safeTx(async (tx) => {
        if (input.teamId !== undefined) {
          await boundLockWait(tx);
          await lockPlayerForUpdate(tx, id);
          const current = await tx.player.findUnique({ where: { id } });
          // A player cannot change team while listed in any squad: squad eligibility would silently break.
          if (input.teamId !== current.teamId && await tx.squadPlayer.count({ where: { playerId: id } }) > 0) {
            throw conflict('PLAYER_IN_SQUAD', 'Remove the player from every squad before changing team');
          }
        }
        const updated = await tx.player.update({ where: { id }, data: input });
        await audit.record({
          actorId: actor.id, action: 'PLAYER_UPDATE', targetType: 'Player', targetId: id, result: 'SUCCESS', requestId,
          before: { fullName: row.fullName, role: row.role, teamId: row.teamId },
          after: { fullName: updated.fullName, role: updated.role, teamId: updated.teamId },
        }, tx);
        return updated;
      });
    },

    async getPlayer({ id }) {
      const row = await db.player.findUnique({ where: { id } });
      if (!row) throw notFound('PLAYER_NOT_FOUND', 'Player not found');
      return row;
    },

    listPlayers({ query }) {
      return paged(db.player, query);
    },

    async createVenue({ actor, input, requestId }) {
      const duplicate = await db.venue.findFirst({ where: { name: input.name, city: input.city, country: input.country } });
      if (duplicate) throw conflict('VENUE_EXISTS', 'This venue already exists');
      return uniqueOr('Venue', 'VENUE_EXISTS', 'This venue already exists', () => safeTx(async (tx) => {
        const row = await tx.venue.create({ data: { ...input } });
        await audit.record({
          actorId: actor.id, action: 'VENUE_CREATE', targetType: 'Venue', targetId: row.id, result: 'SUCCESS',
          requestId, after: { name: row.name, city: row.city, country: row.country },
        }, tx);
        return row;
      }));
    },

    async updateVenue({ actor, id, input, requestId }) {
      const row = await db.venue.findUnique({ where: { id } });
      if (!row) throw notFound('VENUE_NOT_FOUND', 'Venue not found');
      const snapshot = (v) => ({ name: v.name, city: v.city, country: v.country, capacity: v.capacity });
      return uniqueOr('Venue', 'VENUE_EXISTS', 'This venue already exists', () => safeTx(async (tx) => {
        const updated = await tx.venue.update({ where: { id }, data: input });
        await audit.record({
          actorId: actor.id, action: 'VENUE_UPDATE', targetType: 'Venue', targetId: id, result: 'SUCCESS', requestId,
          before: snapshot(row), after: snapshot(updated),
        }, tx);
        return updated;
      }));
    },

    async getVenue({ id }) {
      const row = await db.venue.findUnique({ where: { id } });
      if (!row) throw notFound('VENUE_NOT_FOUND', 'Venue not found');
      return row;
    },

    listVenues({ query }) {
      return paged(db.venue, query);
    },

    // ---- Squads ---------------------------------------------------------------------------------

    async createSquad({ actor, input, requestId }) {
      const tournament = await loadTournament(input.tournamentId);
      await assertOwner(actor, tournament, 'Squad', 'SQUAD_CREATE', requestId);
      await loadTeam(input.teamId);
      const existing = await db.squad.findFirst({ where: { tournamentId: input.tournamentId, teamId: input.teamId } });
      if (existing) throw conflict('SQUAD_EXISTS', 'This team already has a squad in the tournament');
      return uniqueOr('Squad', 'SQUAD_EXISTS', 'This team already has a squad in the tournament', () => safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockEntry(tx, input.tournamentId, input.teamId);
        const inTournament = await tx.tournamentTeam.findFirst({ where: { tournamentId: input.tournamentId, teamId: input.teamId } });
        if (!inTournament) throw invalid('TEAM_NOT_IN_TOURNAMENT', 'The team must be added to the tournament first');
        const row = await tx.squad.create({ data: { tournamentId: input.tournamentId, teamId: input.teamId } });
        await audit.record({
          actorId: actor.id, action: 'SQUAD_CREATE', targetType: 'Squad', targetId: row.id, result: 'SUCCESS',
          requestId, after: { tournamentId: row.tournamentId, teamId: row.teamId },
        }, tx);
        return row;
      }));
    },

    async addSquadPlayer({ actor, squadId, playerId, requestId }) {
      const squad = await loadSquad(squadId);
      const tournament = await loadTournament(squad.tournamentId);
      await assertOwner(actor, tournament, 'Squad', 'SQUAD_ADD_PLAYER', requestId);
      return uniqueOr('SquadPlayer', 'PLAYER_ALREADY_IN_SQUAD', 'This player is already in the squad', () => safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockPlayer(tx, playerId);
        const player = await tx.player.findUnique({ where: { id: playerId } });
        if (!player) throw notFound('PLAYER_NOT_FOUND', 'Player not found');
        if (player.teamId !== squad.teamId) {
          throw invalid('PLAYER_TEAM_MISMATCH', 'Only players belonging to the squad team can be added');
        }
        const existing = await tx.squadPlayer.findFirst({ where: { squadId, playerId } });
        if (existing) throw conflict('PLAYER_ALREADY_IN_SQUAD', 'This player is already in the squad');
        const row = await tx.squadPlayer.create({ data: { squadId, playerId } });
        await audit.record({
          actorId: actor.id, action: 'SQUAD_ADD_PLAYER', targetType: 'Squad', targetId: squadId, result: 'SUCCESS',
          requestId, after: { playerId },
        }, tx);
        return row;
      }));
    },

    async removeSquadPlayer({ actor, squadId, playerId, requestId }) {
      const squad = await loadSquad(squadId);
      const tournament = await loadTournament(squad.tournamentId);
      await assertOwner(actor, tournament, 'Squad', 'SQUAD_REMOVE_PLAYER', requestId);
      return safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockSquadForUpdate(tx, squadId);
        const tournamentMatchIds = (await tx.match.findMany({ where: { tournamentId: squad.tournamentId } })).map((m) => m.id);
        const usedInXI = tournamentMatchIds.length === 0 ? null
          : await tx.playingXIEntry.findFirst({ where: { playerId, matchId: { in: tournamentMatchIds } } });
        if (usedInXI) throw conflict('PLAYER_IN_PLAYING_XI', 'The player is in a playing XI for this tournament');
        const result = await tx.squadPlayer.deleteMany({ where: { squadId, playerId } });
        await audit.record({
          actorId: actor.id, action: 'SQUAD_REMOVE_PLAYER', targetType: 'Squad', targetId: squadId, result: 'SUCCESS',
          requestId, before: { playerId }, after: { removed: result.count },
        }, tx);
        return { removed: result.count };
      });
    },

    async getSquad({ actor, id }) {
      const squad = await loadSquad(id);
      const tournament = await loadTournament(squad.tournamentId);
      if (tournament.createdById !== actor.id) throw notFound('SQUAD_NOT_FOUND', 'Squad not found');
      const players = await db.squadPlayer.findMany({ where: { squadId: id } });
      return { ...squad, playerIds: players.map((p) => p.playerId) };
    },

    // ---- Fixtures, playing XI, toss, operators ------------------------------------------------------

    async createMatch({ actor, input, requestId }) {
      const tournament = await loadTournament(input.tournamentId);
      await assertOwner(actor, tournament, 'Match', 'MATCH_CREATE', requestId);
      if (tournament.status === 'COMPLETED' || tournament.status === 'INACTIVE') {
        throw invalid('TOURNAMENT_NOT_OPEN', 'Fixtures cannot be added to a completed or inactive tournament');
      }
      for (const teamId of [input.teamAId, input.teamBId]) {
        await loadTeam(teamId);
      }
      const venue = await db.venue.findUnique({ where: { id: input.venueId } });
      if (!venue) throw notFound('VENUE_NOT_FOUND', 'Venue not found');
      return safeTx(async (tx) => {
        await boundLockWait(tx);
        for (const teamId of [input.teamAId, input.teamBId].sort()) {
          await lockEntry(tx, input.tournamentId, teamId);
          const listed = await tx.tournamentTeam.findFirst({ where: { tournamentId: input.tournamentId, teamId } });
          if (!listed) throw invalid('TEAM_NOT_IN_TOURNAMENT', 'Both teams must be in the tournament');
        }
        const row = await tx.match.create({
          data: {
            tournamentId: input.tournamentId, format: tournament.format, teamAId: input.teamAId, teamBId: input.teamBId,
            venueId: input.venueId, scheduledStart: input.scheduledStart, status: 'SCHEDULED', createdById: actor.id,
          },
        });
        await audit.record({
          actorId: actor.id, action: 'MATCH_CREATE', targetType: 'Match', targetId: row.id, result: 'SUCCESS',
          requestId, after: { tournamentId: row.tournamentId, format: row.format, status: row.status },
        }, tx);
        return row;
      });
    },

    async getMatch({ actor, id }) {
      const match = await loadMatch(id);
      if (match.createdById !== actor.id) throw notFound('MATCH_NOT_FOUND', 'Match not found');
      const [toss, xi, assignment, officials] = await Promise.all([
        db.toss.findUnique({ where: { matchId: id } }),
        db.playingXIEntry.findMany({ where: { matchId: id } }),
        db.matchAssignment.findFirst({ where: { matchId: id, active: true } }),
        db.matchOfficial.findMany({ where: { matchId: id } }),
      ]);
      // Batting-first team is derived from the toss, never typed in by the Admin.
      const battingFirstTeamId = toss
        ? (toss.decision === 'BAT' ? toss.winnerTeamId : (toss.winnerTeamId === match.teamAId ? match.teamBId : match.teamAId))
        : null;
      return {
        ...match,
        toss: toss ?? null,
        battingFirstTeamId,
        bowlingFirstTeamId: battingFirstTeamId && (battingFirstTeamId === match.teamAId ? match.teamBId : match.teamAId),
        officials: officials.map(({ role, name }) => ({ role, name })),
        playingXI: { [match.teamAId]: xi.filter((e) => e.teamId === match.teamAId).map((e) => e.playerId),
          [match.teamBId]: xi.filter((e) => e.teamId === match.teamBId).map((e) => e.playerId) },
        activeOperatorId: assignment?.operatorId ?? null,
      };
    },

    listMatches({ actor, query }) {
      const where = { createdById: actor.id };
      if (query.tournamentId) where.tournamentId = query.tournamentId;
      if (query.status) where.status = query.status;
      return paged(db.match, query, where);
    },

    async setPlayingXI({ actor, matchId, input, requestId }) {
      const owned = await loadMatch(matchId);
      await assertOwner(actor, owned, 'Match', 'MATCH_SET_XI', requestId);
      if (new Set(input.playerIds).size !== input.playerIds.length) {
        throw invalid('DUPLICATE_PLAYERS', 'A player can appear only once in a playing XI');
      }
      // Every check below reads inside the transaction, after the match row is locked, so it sees the
      // committed state that the write will be based on.
      return safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockMatch(tx, matchId);
        const match = await loadMatchIn(tx, matchId);
        if (!MATCH_EDITABLE.includes(match.status)) throw conflict('MATCH_NOT_EDITABLE', 'The playing XI cannot change once the match has started');
        if (input.teamId !== match.teamAId && input.teamId !== match.teamBId) {
          throw invalid('TEAM_NOT_IN_MATCH', 'The team does not play in this match');
        }
        const squad = await tx.squad.findFirst({ where: { tournamentId: match.tournamentId, teamId: input.teamId } });
        if (!squad) throw invalid('NO_SQUAD', 'The team has no squad in this tournament');
        await lockSquad(tx, squad.id);
        const squadEntries = await tx.squadPlayer.findMany({ where: { squadId: squad.id } });
        const eligible = new Set(squadEntries.map((e) => e.playerId));
        const notInSquad = input.playerIds.filter((p) => !eligible.has(p));
        if (notInSquad.length > 0) {
          throw invalid('PLAYER_NOT_IN_SQUAD', `Players not in the squad: ${notInSquad.length}`);
        }
        const otherTeamId = input.teamId === match.teamAId ? match.teamBId : match.teamAId;
        const clash = await tx.playingXIEntry.findFirst({
          where: { matchId, teamId: otherTeamId, playerId: { in: input.playerIds } },
        });
        if (clash) throw invalid('PLAYER_IN_BOTH_XI', 'A player cannot play for both teams in the same match');

        await tx.playingXIEntry.deleteMany({ where: { matchId, teamId: input.teamId } });
        for (const [index, playerId] of input.playerIds.entries()) {
          await tx.playingXIEntry.create({ data: { matchId, teamId: input.teamId, playerId, battingPosition: index + 1 } });
        }
        await resetReady(tx, match, actor, 'playing XI changed');
        await audit.record({
          actorId: actor.id, action: 'MATCH_SET_XI', targetType: 'Match', targetId: matchId, result: 'SUCCESS',
          requestId, after: { teamId: input.teamId, count: input.playerIds.length },
        }, tx);
        return { teamId: input.teamId, count: input.playerIds.length };
      });
    },

    async setToss({ actor, matchId, input, requestId }) {
      const owned = await loadMatch(matchId);
      await assertOwner(actor, owned, 'Match', 'MATCH_SET_TOSS', requestId);
      return safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockMatch(tx, matchId);
        const match = await loadMatchIn(tx, matchId);
        if (!MATCH_EDITABLE.includes(match.status)) throw conflict('MATCH_NOT_EDITABLE', 'The toss cannot change once the match has started');
        if (input.winnerTeamId !== match.teamAId && input.winnerTeamId !== match.teamBId) {
          throw invalid('TOSS_WINNER_NOT_IN_MATCH', 'The toss winner must be one of the two teams');
        }
        const existing = await tx.toss.findUnique({ where: { matchId } });
        const data = { winnerTeamId: input.winnerTeamId, decision: input.decision, decidedById: actor.id };
        const toss = existing
          ? await tx.toss.update({ where: { matchId }, data })
          : await tx.toss.create({ data: { matchId, ...data } });
        await resetReady(tx, match, actor, 'toss changed');
        await audit.record({
          actorId: actor.id, action: 'MATCH_SET_TOSS', targetType: 'Match', targetId: matchId, result: 'SUCCESS',
          requestId, before: existing ? { winnerTeamId: existing.winnerTeamId, decision: existing.decision } : undefined,
          after: { winnerTeamId: toss.winnerTeamId, decision: toss.decision },
        }, tx);
        return toss;
      });
    },

    /**
     * Assigns one ACTIVE SCORING_OPERATOR to the match. The previous active assignment is kept as
     * history (active = false, unassignedAt set). The database allows only one active row per match:
     * the match lock makes a concurrent second assignment wait, and if a conflicting row still reaches the
     * insert, the partial unique index rejects it and is reported as 409 ASSIGNMENT_CONFLICT.
     */
    async assignOperator({ actor, matchId, operatorId, requestId }) {
      const owned = await loadMatch(matchId);
      await assertOwner(actor, owned, 'Match', 'MATCH_ASSIGN_OPERATOR', requestId);
      // Scope is decided on the account's ownership and role, which an Admin cannot change.
      const candidate = await db.user.findUnique({ where: { id: operatorId } });
      if (!candidate) throw notFound('OPERATOR_NOT_FOUND', 'Operator not found');
      if (!canManageOperator(actor, candidate)) {
        await audit.record({
          actorId: actor.id, action: 'MATCH_ASSIGN_OPERATOR', targetType: 'Match', targetId: matchId,
          result: 'DENIED', requestId, after: { reason: 'operator_out_of_scope' },
        });
        throw new AppError(403, 'FORBIDDEN', 'You can assign only Scoring Operators you created');
      }
      try {
        return await safeTx(async (tx) => {
          await boundLockWait(tx);
          await lockMatch(tx, matchId);
          await lockOperator(tx, operatorId);
          const match = await loadMatchIn(tx, matchId);
          if (!MATCH_EDITABLE.includes(match.status)) throw conflict('MATCH_NOT_EDITABLE', 'Operators cannot change once the match has started');
          // Status can change at any time, so eligibility is read after the operator row is locked.
          const operator = await tx.user.findUnique({ where: { id: operatorId } });
          if (!operator) throw notFound('OPERATOR_NOT_FOUND', 'Operator not found');
          if (operator.role !== 'SCORING_OPERATOR' || operator.status !== 'ACTIVE') {
            throw invalid('OPERATOR_NOT_ELIGIBLE', 'Only an active Scoring Operator can be assigned');
          }
          const previous = await tx.matchAssignment.findFirst({ where: { matchId, active: true } });
          if (previous) {
            await tx.matchAssignment.updateMany({
              where: { matchId, active: true }, data: { active: false, unassignedAt: now() },
            });
          }
          const row = await tx.matchAssignment.create({
            data: { matchId, operatorId, assignedById: actor.id, active: true },
          });
          await resetReady(tx, match, actor, 'operator changed');
          // Notifications commit or roll back with the assignment. The dedupe key is the assignment itself.
          const [teamA, teamB] = await Promise.all([match.teamAId, match.teamBId].map((teamId) => tx.team.findUnique({ where: { id: teamId } })));
          const fixture = `${teamA.name} v ${teamB.name}, ${match.scheduledStart.toISOString()}`;
          await tx.notification.create({
            data: { userId: operatorId, type: 'MATCH_ASSIGNED', title: 'Match assigned', body: `You are assigned to score ${fixture}.`, dedupeKey: `assignment:${row.id}` },
          });
          if (previous && previous.operatorId !== operatorId) {
            await tx.notification.create({
              data: { userId: previous.operatorId, type: 'MATCH_UNASSIGNED', title: 'Match reassigned', body: `You are no longer assigned to score ${fixture}.`, dedupeKey: `unassignment:${previous.id}` },
            });
          }
          await audit.record({
            actorId: actor.id, action: 'MATCH_ASSIGN_OPERATOR', targetType: 'Match', targetId: matchId, result: 'SUCCESS',
            requestId, before: previous ? { operatorId: previous.operatorId } : undefined, after: { operatorId },
          }, tx);
          return row;
        });
      } catch (error) {
        if (isActiveAssignmentConflict(error)) {
          throw conflict('ASSIGNMENT_CONFLICT', 'This match already has an active operator assignment. Refresh and try again.');
        }
        throw error;
      }
    },

    /** Every assignment of the match, oldest first, including replaced ones. Owner only. */
    async assignmentHistory({ actor, matchId }) {
      const match = await loadMatch(matchId);
      if (match.createdById !== actor.id) throw notFound('MATCH_NOT_FOUND', 'Match not found');
      const rows = await db.matchAssignment.findMany({ where: { matchId }, orderBy: { assignedAt: 'asc' } });
      const operators = rows.length === 0 ? [] : await db.user.findMany({ where: { id: { in: rows.map((r) => r.operatorId) } } });
      const nameOf = new Map(operators.map((o) => [o.id, o.displayName]));
      return {
        items: rows.map((r) => ({
          id: r.id, operatorId: r.operatorId, operatorName: nameOf.get(r.operatorId) ?? null, assignedById: r.assignedById,
          active: r.active, assignedAt: r.assignedAt, unassignedAt: r.unassignedAt,
        })),
      };
    },

    /** Replaces the match officials. Optional information: it does not affect readiness. */
    async setOfficials({ actor, matchId, input, requestId }) {
      const owned = await loadMatch(matchId);
      await assertOwner(actor, owned, 'Match', 'MATCH_SET_OFFICIALS', requestId);
      return safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockMatch(tx, matchId);
        const match = await loadMatchIn(tx, matchId);
        if (!MATCH_EDITABLE.includes(match.status)) throw conflict('MATCH_NOT_EDITABLE', 'Officials cannot change once the match has started');
        const before = (await tx.matchOfficial.findMany({ where: { matchId } })).map(({ role, name }) => ({ role, name }));
        await tx.matchOfficial.deleteMany({ where: { matchId } });
        for (const { role, name } of input.officials) await tx.matchOfficial.create({ data: { matchId, role, name } });
        await audit.record({
          actorId: actor.id, action: 'MATCH_SET_OFFICIALS', targetType: 'Match', targetId: matchId, result: 'SUCCESS',
          requestId, before: { officials: before }, after: { officials: input.officials },
        }, tx);
        return { officials: input.officials };
      });
    },

    async readiness({ actor, matchId }) {
      const match = await loadMatch(matchId);
      if (match.createdById !== actor.id) throw notFound('MATCH_NOT_FOUND', 'Match not found');
      return computeReadiness(db, match);
    },

    /**
     * Marks the match READY. Readiness is checked inside the same transaction, after the match row and the
     * assigned operator row are locked, so a concurrent XI, toss, assignment or deactivation cannot leave a
     * match READY on stale readiness data.
     */
    async markReady({ actor, matchId, requestId }) {
      const owned = await loadMatch(matchId);
      await assertOwner(actor, owned, 'Match', 'MATCH_MARK_READY', requestId);
      return safeTx(async (tx) => {
        await boundLockWait(tx);
        await lockMatch(tx, matchId);
        const match = await loadMatchIn(tx, matchId);
        const readiness = await computeReadiness(tx, match, { lock: true });
        if (!readiness.ready) {
          throw invalid('MATCH_NOT_READY', 'The match does not meet every readiness check');
        }
        if (match.status === 'READY') return { status: 'READY', ...readiness };
        await tx.match.update({ where: { id: matchId }, data: { status: 'READY' } });
        await tx.matchStatusHistory.create({
          data: { matchId, fromStatus: match.status, toStatus: 'READY', changedById: actor.id, reason: 'readiness passed' },
        });
        await audit.record({
          actorId: actor.id, action: 'MATCH_MARK_READY', targetType: 'Match', targetId: matchId, result: 'SUCCESS',
          requestId, before: { status: match.status }, after: { status: 'READY' },
        }, tx);
        return { status: 'READY', ...readiness };
      });
    },

    /** Admin dashboard: counts that come from database rows owned by this Admin. */
    async overview({ actor }) {
      const ownMatches = await db.match.findMany({ where: { createdById: actor.id } });
      const ownMatchIds = ownMatches.map((m) => m.id);
      const count = (status) => ownMatches.filter((m) => status.includes(m.status)).length;
      const ownOperators = { role: 'SCORING_OPERATOR', createdById: actor.id };
      const [tournaments, activeAssignments, teams, venues, players, operators, activeOperators] = await Promise.all([
        db.tournament.count({ where: { createdById: actor.id } }),
        ownMatchIds.length === 0 ? 0 : db.matchAssignment.count({ where: { active: true, matchId: { in: ownMatchIds } } }),
        db.team.count(),
        db.venue.count(),
        db.player.count(),
        db.user.count({ where: ownOperators }),
        db.user.count({ where: { ...ownOperators, status: 'ACTIVE' } }),
      ]);
      const upcoming = count(['SCHEDULED', 'READY']);
      const live = count(['LIVE', 'INNINGS_BREAK']);
      const completed = count(['COMPLETED']);
      return {
        matches: { upcoming, live, completed },
        tournaments,
        activeAssignments,
        operators: { total: operators, active: activeOperators },
        masterData: { teams, venues, players },
        generatedAt: now().toISOString(),
      };
    },
  };

  async function paged(model, query, extraWhere = {}) {
    const where = { ...extraWhere };
    const [rows, total] = await Promise.all([
      model.findMany({ where, orderBy: { createdAt: 'desc' }, ...offset(query) }),
      model.count({ where }),
    ]);
    return { items: rows, ...pageInfo(query, total) };
  }
}
