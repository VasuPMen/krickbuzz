import { AppError } from '../utils/AppError.js';
import { withReadRetry } from '../repositories/connectionRetry.js';
import { FORMAT_RULES, BALLS_PER_OVER, oversText } from '../scoring/rules.js';

const GROUPS = {
  live: ['LIVE', 'INNINGS_BREAK'],
  upcoming: ['SCHEDULED', 'READY'],
  completed: ['COMPLETED', 'NO_RESULT', 'ABANDONED', 'CANCELLED'],
};
/** Statistics count finished matches only, so a score that may still be corrected never changes a record. */
export const FINISHED_STATUS = ['COMPLETED', 'NO_RESULT'];
const FINISHED = { match: { status: { in: FINISHED_STATUS } } };
export const TEAM = { id: true, name: true, countryCode: true, logoUrl: true };
export const PLAYER = { id: true, fullName: true, role: true, photoUrl: true, team: { select: TEAM } };
export const TOURNAMENT = { id: true, name: true, format: true, status: true, description: true, startDate: true, endDate: true };
export const MATCH_CARD = {
  id: true, format: true, status: true, scheduledStart: true, resultSummary: true, winnerTeamId: true,
  teamA: { select: TEAM }, teamB: { select: TEAM }, tournament: { select: { id: true, name: true } }, venue: { select: { name: true, city: true } },
  innings: { orderBy: { number: 'asc' }, select: { number: true, battingTeamId: true, scorecard: { select: { totalRuns: true, wickets: true, legalBalls: true } } } },
};

const groupOf = (status) => Object.keys(GROUPS).find((group) => GROUPS[group].includes(status));
/** Adds whether a match is live, upcoming or completed. */
export const matchCard = (match) => ({ ...match, group: groupOf(match.status) });

const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;
export const ratio = (value, count, unit = 1) => (count === 0 ? null : round((value * unit) / count, 2));
export const sum = (rows, field) => rows.reduce((total, row) => total + row[field], 0);

/**
 * Points and net run rate for each team, from finished matches. A win is worth two points; a tie, no result or abandoned
 * match one each. Net run rate uses completed matches only, and a side bowled out is counted as using all its overs.
 */
export function pointsTable(teams, matches, format) {
  const fullInnings = FORMAT_RULES[format].maxOvers * BALLS_PER_OVER;
  const table = new Map(teams.map((team) => [team.id, { team, played: 0, won: 0, lost: 0, tied: 0, noResult: 0, points: 0, runsFor: 0, ballsFor: 0, runsAgainst: 0, ballsAgainst: 0 }]));
  for (const match of matches) {
    const sides = [match.teamAId, match.teamBId].map((id) => table.get(id));
    if (sides.some((side) => !side) || !['COMPLETED', 'NO_RESULT', 'ABANDONED'].includes(match.status)) continue;
    for (const side of sides) {
      side.played += 1;
      if (match.status !== 'COMPLETED') { side.noResult += 1; side.points += 1; } else if (match.winnerTeamId === null) { side.tied += 1; side.points += 1; } else if (match.winnerTeamId === side.team.id) { side.won += 1; side.points += 2; } else side.lost += 1;
    }
    if (match.status !== 'COMPLETED') continue;
    for (const { battingTeamId, endReason, scorecard } of match.innings) {
      const balls = endReason === 'ALL_OUT' ? fullInnings : scorecard.legalBalls;
      const batting = table.get(battingTeamId);
      const bowling = sides.find((side) => side !== batting);
      batting.runsFor += scorecard.totalRuns;
      batting.ballsFor += balls;
      bowling.runsAgainst += scorecard.totalRuns;
      bowling.ballsAgainst += balls;
    }
  }
  const rate = (runs, balls) => (balls === 0 ? 0 : (runs * BALLS_PER_OVER) / balls);
  return [...table.values()]
    .map(({ runsFor, ballsFor, runsAgainst, ballsAgainst, ...row }) => ({ ...row, netRunRate: round(rate(runsFor, ballsFor) - rate(runsAgainst, ballsAgainst), 3) }))
    .sort((a, b) => b.points - a.points || b.netRunRate - a.netRunRate || a.team.name.localeCompare(b.team.name));
}

/** Career figures in one format, from stored innings. */
export function playerFigures(batting, bowling) {
  const outs = batting.filter((row) => row.isOut).length;
  const best = [...batting].sort((a, b) => b.runs - a.runs || Number(a.isOut) - Number(b.isOut))[0];
  const spell = [...bowling].sort((a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded)[0];
  const [runs, balls, conceded, bowled, wickets] = [sum(batting, 'runs'), sum(batting, 'balls'), sum(bowling, 'runsConceded'), sum(bowling, 'legalBalls'), sum(bowling, 'wickets')];
  return {
    batting: { innings: batting.length, runs, balls, fours: sum(batting, 'fours'), sixes: sum(batting, 'sixes'), notOuts: batting.length - outs, highest: best ? `${best.runs}${best.isOut ? '' : '*'}` : null, average: ratio(runs, outs), strikeRate: ratio(runs, balls, 100) },
    bowling: { innings: bowling.length, overs: oversText(bowled), runs: conceded, wickets, maidens: sum(bowling, 'maidens'), best: spell ? `${spell.wickets}/${spell.runsConceded}` : null, average: ratio(conceded, wickets), economy: ratio(conceded, bowled, BALLS_PER_OVER), strikeRate: ratio(bowled, wickets) },
  };
}

/** Public, read-only cricket data. Every query selects its fields, so accounts and internal records can never leak. */
export function createPublicService({ prisma, scoring }) {
  const db = withReadRetry(prisma);
  const notFound = (what) => new AppError(404, `${what.toUpperCase()}_NOT_FOUND`, `${what} not found`);
  const soonest = [{ scheduledStart: 'asc' }, { id: 'asc' }];
  const newest = [{ scheduledStart: 'desc' }, { id: 'desc' }];
  const visible = { status: { not: 'INACTIVE' } };

  async function page(model, { page: number, pageSize }, args) {
    const [items, total] = await Promise.all([
      model.findMany({ ...args, skip: (number - 1) * pageSize, take: pageSize }), model.count({ where: args.where }),
    ]);
    return { items, page: number, pageSize, total, totalPages: Math.ceil(total / pageSize) };
  }

  const matchesOf = async (where, group, take) => (await db.match.findMany({
    where: { ...where, status: { in: GROUPS[group] } }, orderBy: group === 'completed' ? newest : soonest, take, select: MATCH_CARD,
  })).map(matchCard);
  const allGroups = async (where) => {
    const [live, upcoming, completed] = await Promise.all(Object.keys(GROUPS).map((group) => matchesOf(where, group, 20)));
    return { live, upcoming, completed };
  };

  /** The players with the most of `field`, in finished matches. */
  async function leaders(model, field, take) {
    const rows = await prisma[model].groupBy({ by: ['playerId'], where: { innings: FINISHED }, _sum: { [field]: true }, orderBy: [{ _sum: { [field]: 'desc' } }, { playerId: 'asc' }], take });
    const scored = rows.filter((row) => row._sum[field] > 0);
    const players = await db.player.findMany({ where: { id: { in: scored.map((row) => row.playerId) } }, select: PLAYER });
    return scored.map((row) => ({ ...players.find((p) => p.id === row.playerId), [field]: row._sum[field] }));
  }

  return {
    async home() {
      const [live, upcoming, recent, tournaments, teams, batters, bowlers, played, totals] = await Promise.all([
        matchesOf({}, 'live', 10), matchesOf({}, 'upcoming', 6), matchesOf({}, 'completed', 6),
        db.tournament.findMany({ where: { status: { in: ['ACTIVE', 'UPCOMING'] } }, orderBy: [{ status: 'desc' }, { startDate: 'asc' }], take: 4, select: TOURNAMENT }),
        db.team.findMany({ orderBy: [{ favorites: { _count: 'desc' } }, { name: 'asc' }], take: 8, select: TEAM }),
        leaders('batterInningsStats', 'runs', 5), leaders('bowlerInningsStats', 'wickets', 5),
        db.match.count({ where: { status: 'COMPLETED' } }),
        prisma.scorecard.aggregate({ where: { innings: FINISHED }, _sum: { totalRuns: true, wickets: true } }),
      ]);
      return { live, upcoming, recent, tournaments, teams, batters, bowlers, statistics: { matches: played, runs: totals._sum.totalRuns ?? 0, wickets: totals._sum.wickets ?? 0 } };
    },

    async listMatches({ group, ...query }) {
      const result = await page(db.match, query, {
        where: group ? { status: { in: GROUPS[group] } } : {}, orderBy: group === 'live' || group === 'upcoming' ? soonest : newest, select: MATCH_CARD,
      });
      return { ...result, items: result.items.map(matchCard) };
    },
    getMatch: ({ id }) => scoring.getPublicMatch({ matchId: id }),

    listTournaments: (query) => page(db.tournament, query, { where: visible, orderBy: [{ startDate: 'desc' }, { id: 'asc' }], select: TOURNAMENT }),
    async getTournament({ id }) {
      const row = await db.tournament.findFirst({ where: { id, ...visible }, select: { ...TOURNAMENT, teams: { select: { team: { select: TEAM } }, orderBy: { team: { name: 'asc' } } } } });
      if (!row) throw notFound('Tournament');
      return { ...row, teams: row.teams.map((t) => t.team), matches: await allGroups({ tournamentId: id }) };
    },
    async getPointsTable({ id }) {
      const row = await db.tournament.findFirst({
        where: { id, ...visible },
        select: {
          ...TOURNAMENT, teams: { select: { team: { select: TEAM } } },
          matches: { select: { status: true, teamAId: true, teamBId: true, winnerTeamId: true, innings: { select: { battingTeamId: true, endReason: true, scorecard: { select: { totalRuns: true, legalBalls: true } } } } } },
        },
      });
      if (!row) throw notFound('Tournament');
      const { teams, matches, ...tournament } = row;
      return { tournament, rows: pointsTable(teams.map((t) => t.team), matches, tournament.format) };
    },

    listTeams: ({ search, ...query }) => page(db.team, query, { where: search ? { name: { contains: search, mode: 'insensitive' } } : {}, orderBy: { name: 'asc' }, select: TEAM }),
    async getTeam({ id }) {
      const row = await db.team.findUnique({ where: { id }, select: { ...TEAM, players: { orderBy: { fullName: 'asc' }, select: { id: true, fullName: true, role: true, photoUrl: true } } } });
      if (!row) throw notFound('Team');
      const either = { OR: [{ teamAId: id }, { teamBId: id }] };
      const [matches, played, won, tied] = await Promise.all([
        allGroups(either), db.match.count({ where: { ...either, status: 'COMPLETED' } }), db.match.count({ where: { winnerTeamId: id, status: 'COMPLETED' } }),
        db.match.count({ where: { ...either, status: 'COMPLETED', winnerTeamId: null } }),
      ]);
      return { ...row, record: { played, won, lost: played - won - tied, tied }, matches };
    },

    listPlayers: ({ search, ...query }) => page(db.player, query, { where: search ? { fullName: { contains: search, mode: 'insensitive' } } : {}, orderBy: [{ fullName: 'asc' }, { id: 'asc' }], select: PLAYER }),
    async getPlayer({ id }) {
      const row = await db.player.findUnique({ where: { id }, select: { ...PLAYER, battingStyle: true, bowlingStyle: true } });
      if (!row) throw notFound('Player');
      const args = { where: { playerId: id, innings: FINISHED }, include: { innings: { select: { match: { select: { format: true } } } } } };
      const [batting, bowling, matches] = await Promise.all([
        db.batterInningsStats.findMany(args), db.bowlerInningsStats.findMany(args),
        db.match.findMany({ where: { playingXI: { some: { playerId: id } }, ...FINISHED.match }, select: { format: true } }),
      ]);
      const statistics = Object.keys(FORMAT_RULES).map((format) => {
        const inFormat = (list) => list.filter((r) => r.innings.match.format === format);
        return { format, matches: matches.filter((m) => m.format === format).length, ...playerFigures(inFormat(batting), inFormat(bowling)) };
      }).filter((s) => s.matches > 0);
      return { ...row, statistics };
    },
  };
}
