import { AppError } from '../utils/AppError.js';
import { withReadRetry } from '../repositories/connectionRetry.js';
import { MATCH_CARD, PLAYER, TEAM, TOURNAMENT, pointsTable } from './public.service.js';

const PERSON = { select: { id: true, displayName: true } };
const MATCH_ROW = { ...MATCH_CARD, createdBy: PERSON, assignments: { where: { active: true }, select: { operator: { select: { id: true, displayName: true, status: true } } } } };
const matchRow = ({ assignments, ...match }) => ({ ...match, operator: assignments[0]?.operator ?? null });
const TOURNAMENT_ROW = { ...TOURNAMENT, createdBy: PERSON, _count: { select: { teams: true, matches: true } } };
const contains = (search) => ({ contains: search, mode: 'insensitive' });
const FINISHED = ['COMPLETED', 'NO_RESULT'];

/** What each role may do, as the server enforces it. The four roles are fixed, so this is shown and never edited. */
export const ROLE_RULES = Object.freeze({
  SUPER_ADMIN: ['Create Admins; suspend and reactivate every other account', 'Monitor all tournaments, matches and operators', 'Read audit logs and system health', 'Change platform configuration'],
  ADMIN: ['Manage own tournaments, squads and matches', 'Maintain shared teams, players and venues', 'Create and assign own Scoring Operators', 'Cannot enter scores'],
  SCORING_OPERATOR: ['See and score assigned matches only', 'Correct scores until a match is completed', 'Cannot change cricket master data'],
  USER: ['Follow teams, players and tournaments', 'Receive notifications and set preferences', 'Cannot change official cricket data'],
});

/** Read-only lists for the Admin and Super Admin workspaces. An Admin only ever sees its own tournaments and matches. */
export function createDashboardViews({ prisma }) {
  const db = withReadRetry(prisma);
  async function page(model, { page: number, pageSize }, args) {
    const [items, total] = await Promise.all([model.findMany({ ...args, skip: (number - 1) * pageSize, take: pageSize }), model.count({ where: args.where })]);
    return { items, page: number, pageSize, total, totalPages: Math.ceil(total / pageSize) };
  }
  const matches = async (where, { status, tournamentId, ...query }) => {
    const result = await page(db.match, query, {
      where: { ...where, ...(status ? { status } : {}), ...(tournamentId ? { tournamentId } : {}) }, orderBy: [{ scheduledStart: 'desc' }, { id: 'desc' }], select: MATCH_ROW,
    });
    return { ...result, items: result.items.map(matchRow) };
  };
  const tournaments = (where, { status, ...query }) => page(db.tournament, query, {
    where: { ...where, ...(status ? { status } : {}) }, orderBy: [{ startDate: 'desc' }, { id: 'asc' }], select: TOURNAMENT_ROW,
  });
  const notFound = (what) => new AppError(404, `${what.toUpperCase()}_NOT_FOUND`, `${what} not found`);

  return {
    adminMatches: ({ actor, query }) => matches({ createdById: actor.id }, query),
    adminTournaments: ({ actor, query }) => tournaments({ createdById: actor.id }, query),
    allMatches: ({ query }) => matches({}, query),
    allTournaments: ({ query }) => tournaments({}, query),
    teams: ({ query: { search, ...query } }) => page(db.team, query, { where: search ? { name: contains(search) } : {}, orderBy: { name: 'asc' }, select: TEAM }),
    players: ({ query: { search, teamId, ...query } }) => page(db.player, query, {
      where: { ...(search ? { fullName: contains(search) } : {}), ...(teamId ? { teamId } : {}) }, orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
      select: { ...PLAYER, teamId: true, battingStyle: true, bowlingStyle: true },
    }),
    venues: ({ query: { search, ...query } }) => page(db.venue, query, { where: search ? { name: contains(search) } : {}, orderBy: { name: 'asc' } }),

    /** A tournament with its teams and their squads, by name. */
    async adminTournament({ actor, id }) {
      const row = await db.tournament.findFirst({
        where: { id, createdById: actor.id },
        select: { ...TOURNAMENT, teams: { select: { team: { select: TEAM } }, orderBy: { team: { name: 'asc' } } }, squads: { select: { id: true, teamId: true, players: { select: { player: { select: PLAYER } }, orderBy: { player: { fullName: 'asc' } } } } } },
      });
      if (!row) throw notFound('Tournament');
      return { ...row, teams: row.teams.map(({ team }) => { const squad = row.squads.find((s) => s.teamId === team.id); return { ...team, squadId: squad?.id ?? null, squad: squad?.players.map((p) => p.player) ?? [] }; }), squads: undefined };
    },

    /** Totals, results and leading players of one of the Admin's tournaments, from finished matches. */
    async adminAnalytics({ actor, id }) {
      const row = await db.tournament.findFirst({
        where: { id, createdById: actor.id },
        select: {
          ...TOURNAMENT, teams: { select: { team: { select: TEAM } } },
          matches: { orderBy: { scheduledStart: 'asc' }, select: { id: true, status: true, teamAId: true, teamBId: true, winnerTeamId: true, teamA: { select: TEAM }, teamB: { select: TEAM }, innings: { select: { battingTeamId: true, endReason: true, scorecard: { select: { totalRuns: true, wickets: true, legalBalls: true } } } } } },
        },
      });
      if (!row) throw notFound('Tournament');
      const finished = row.matches.filter((m) => FINISHED.includes(m.status));
      const leaders = async (model, field) => {
        const top = await prisma[model].groupBy({ by: ['playerId'], where: { innings: { match: { tournamentId: id, status: { in: FINISHED } } } }, _sum: { [field]: true }, orderBy: [{ _sum: { [field]: 'desc' } }, { playerId: 'asc' }], take: 10 });
        const people = await db.player.findMany({ where: { id: { in: top.map((t) => t.playerId) } }, select: PLAYER });
        return top.filter((t) => t._sum[field] > 0).map((t) => ({ ...people.find((p) => p.id === t.playerId), [field]: t._sum[field] }));
      };
      const runsOf = (m, teamId) => m.innings.find((i) => i.battingTeamId === teamId)?.scorecard?.totalRuns ?? 0;
      const cards = finished.flatMap((m) => m.innings.map((i) => i.scorecard)).filter(Boolean);
      const [batters, bowlers] = await Promise.all([leaders('batterInningsStats', 'runs'), leaders('bowlerInningsStats', 'wickets')]);
      return {
        tournament: { id: row.id, name: row.name, format: row.format },
        totals: { matches: row.matches.length, finished: finished.length, runs: cards.reduce((n, c) => n + c.totalRuns, 0), wickets: cards.reduce((n, c) => n + c.wickets, 0) },
        matches: finished.map((m) => ({ id: m.id, teamA: m.teamA.name, teamB: m.teamB.name, runsA: runsOf(m, m.teamAId), runsB: runsOf(m, m.teamBId) })),
        table: pointsTable(row.teams.map((t) => t.team), row.matches, row.format), batters, bowlers,
      };
    },

    async roles() {
      const rows = await prisma.user.groupBy({ by: ['role', 'status'], _count: true });
      return { items: Object.entries(ROLE_RULES).map(([role, rules]) => ({
        role, rules, accounts: rows.filter((r) => r.role === role).reduce((n, r) => n + r._count, 0), suspended: rows.find((r) => r.role === role && r.status === 'SUSPENDED')?._count ?? 0,
      })) };
    },
  };
}
