import { AppError } from '../utils/AppError.js';
import { withReadRetry } from '../repositories/connectionRetry.js';
import { BALLS_PER_OVER, oversText } from '../scoring/rules.js';
import { FINISHED_STATUS, PLAYER, TEAM, playerFigures, ratio, sum } from './public.service.js';

/** Rates mean little after a ball or two, so a player needs this much play to appear on a rate leaderboard. */
export const MINIMUM = Object.freeze({ average: 1, strikeRate: 20, bowlingAverage: 1, economy: 24, bowlingStrikeRate: 1 });

const perOver = (runs, balls) => ratio(runs, balls, BALLS_PER_OVER);
/** Each board: which table it reads, how the value is made, and which end is best. `needs` is the minimum of `of`. */
const BATTING = {
  runs: { value: (t) => t.runs }, highest: { value: (t) => t.best }, fours: { value: (t) => t.fours }, sixes: { value: (t) => t.sixes },
  average: { value: (t) => ratio(t.runs, t.outs), of: 'outs' }, strikeRate: { value: (t) => ratio(t.runs, t.balls, 100), of: 'balls' },
};
const BOWLING = {
  wickets: { value: (t) => t.wickets }, maidens: { value: (t) => t.maidens },
  bowlingAverage: { value: (t) => ratio(t.runsConceded, t.wickets), of: 'wickets', lowest: true },
  economy: { value: (t) => perOver(t.runsConceded, t.legalBalls), of: 'legalBalls', lowest: true },
  bowlingStrikeRate: { value: (t) => ratio(t.legalBalls, t.wickets), of: 'wickets', lowest: true },
};
export const BOARDS = Object.freeze([...Object.keys(BATTING), ...Object.keys(BOWLING)]);

/** Runs and wickets over by over, for charts. `otherRuns` are penalty runs that belong to no over of this innings. */
export function inningsCharts(innings) {
  let runs = 0;
  let wickets = 0;
  const overs = innings.overSummaries.map((over) => {
    const out = over.balls.filter((ball) => ball.label.startsWith('W')).length;
    runs += over.runs;
    wickets += out;
    return { over: over.overNumber, runs: over.runs, wickets: out, totalRuns: runs, totalWickets: wickets, runRate: ratio(runs, over.overNumber) };
  });
  const last = overs.at(-1);
  // The latest over may be unfinished, so its rate uses the balls really bowled.
  if (last) last.runRate = perOver(runs, innings.legalBalls);
  return { number: innings.number, battingTeamId: innings.battingTeamId, total: innings.total, overs, otherRuns: innings.total - runs };
}

/** One team's results and innings in one format, newest match first. */
export function teamFigures(teamId, matches) {
  const own = [];
  const against = [];
  const results = matches.map((match) => {
    const mine = match.innings.find((i) => i.battingTeamId === teamId);
    const theirs = match.innings.find((i) => i.battingTeamId !== teamId);
    if (mine) own.push({ ...mine.scorecard, allOut: mine.endReason === 'ALL_OUT' });
    if (theirs) against.push(theirs.scorecard);
    const outcome = match.status !== 'COMPLETED' ? 'N' : match.winnerTeamId === null ? 'T' : match.winnerTeamId === teamId ? 'W' : 'L';
    return { matchId: match.id, opponent: (match.teamA.id === teamId ? match.teamB : match.teamA).name, date: match.scheduledStart, outcome, scored: mine?.scorecard.totalRuns ?? null, conceded: theirs?.scorecard.totalRuns ?? null };
  });
  const count = (outcome) => results.filter((r) => r.outcome === outcome).length;
  const totals = own.map((s) => s.totalRuns);
  const allOut = own.filter((s) => s.allOut).map((s) => s.totalRuns);
  const side = (cards) => ({ innings: cards.length, runs: sum(cards, 'totalRuns'), wickets: sum(cards, 'wickets'), overs: oversText(sum(cards, 'legalBalls')), runRate: perOver(sum(cards, 'totalRuns'), sum(cards, 'legalBalls')) });
  return {
    record: { matches: results.length, won: count('W'), lost: count('L'), tied: count('T'), noResult: count('N') },
    batting: { ...side(own), highest: totals.length ? Math.max(...totals) : null, lowestAllOut: allOut.length ? Math.min(...allOut) : null },
    bowling: side(against),
    form: results.slice(0, 5).map((r) => r.outcome),
    recent: results.slice(0, 10),
  };
}

/** Analytics from stored official records. Read-only, and limited to matches that have finished. */
export function createAnalyticsService({ prisma, scoring }) {
  const db = withReadRetry(prisma);
  const finished = (where) => ({ ...where, status: { in: FINISHED_STATUS } });
  // A hidden tournament has no public leaderboard.
  const scope = ({ tournamentId, format }) => finished({ ...(tournamentId ? { tournamentId } : {}), format, tournament: { status: { not: 'INACTIVE' } } });

  async function team(id) {
    const row = await db.team.findUnique({ where: { id }, select: TEAM });
    if (!row) throw new AppError(404, 'TEAM_NOT_FOUND', 'Team not found');
    return row;
  }
  const teamMatches = (where, format) => db.match.findMany({
    where: { ...where, format, status: { in: [...FINISHED_STATUS, 'ABANDONED'] } }, orderBy: [{ scheduledStart: 'desc' }, { id: 'desc' }],
    select: {
      id: true, status: true, winnerTeamId: true, scheduledStart: true, teamA: { select: TEAM }, teamB: { select: TEAM },
      innings: { select: { battingTeamId: true, endReason: true, scorecard: { select: { totalRuns: true, wickets: true, legalBalls: true } } } },
    },
  });
  const playedBy = (id) => ({ OR: [{ teamAId: id }, { teamBId: id }] });

  return {
    async matchCharts({ id }) {
      const match = await scoring.getPublicMatch({ matchId: id });
      return { matchId: id, version: match.version, teams: match.teams.map(({ id: teamId, name }) => ({ id: teamId, name })), innings: match.innings.map(inningsCharts) };
    },

    /** Players ranked by one figure. Equal values share a place; the order then follows the player's name. */
    async leaderboard({ board, page, pageSize, ...filter }) {
      if (filter.tournamentId && !(await db.tournament.findFirst({ where: { id: filter.tournamentId, status: { not: 'INACTIVE' } } }))) throw new AppError(404, 'TOURNAMENT_NOT_FOUND', 'Tournament not found');
      const batting = board in BATTING;
      const { value, of, lowest } = batting ? BATTING[board] : BOWLING[board];
      const where = { innings: { match: scope(filter) } };
      let totals;
      if (batting) {
        const [rows, outs] = await Promise.all([
          prisma.batterInningsStats.groupBy({ by: ['playerId'], where, _sum: { runs: true, balls: true, fours: true, sixes: true }, _max: { runs: true }, _count: true }),
          prisma.batterInningsStats.groupBy({ by: ['playerId'], where: { ...where, isOut: true }, _count: true }),
        ]);
        const dismissed = new Map(outs.map((r) => [r.playerId, r._count]));
        totals = rows.map((r) => ({ playerId: r.playerId, innings: r._count, ...r._sum, best: r._max.runs, outs: dismissed.get(r.playerId) ?? 0 }));
      } else {
        const rows = await prisma.bowlerInningsStats.groupBy({ by: ['playerId'], where, _sum: { legalBalls: true, runsConceded: true, wickets: true, maidens: true }, _count: true });
        totals = rows.map((r) => ({ playerId: r.playerId, innings: r._count, ...r._sum }));
      }
      const ranked = totals.filter((t) => !of || t[of] >= MINIMUM[board]).map((t) => ({ playerId: t.playerId, innings: t.innings, value: value(t) })).filter((t) => of || t.value > 0);
      const names = new Map((await db.player.findMany({ where: { id: { in: ranked.map((r) => r.playerId) } }, select: PLAYER })).map((p) => [p.id, p]));
      ranked.sort((a, b) => (lowest ? a.value - b.value : b.value - a.value) || names.get(a.playerId).fullName.localeCompare(names.get(b.playerId).fullName) || a.playerId.localeCompare(b.playerId));
      let place = 0;
      const items = ranked.map((row, i) => { if (i === 0 || row.value !== ranked[i - 1].value) place = i + 1; return { place, player: names.get(row.playerId), innings: row.innings, value: row.value }; });
      return { board, minimum: of ? { amount: MINIMUM[board], of } : null, items: items.slice((page - 1) * pageSize, page * pageSize), page, pageSize, total: items.length, totalPages: Math.ceil(items.length / pageSize) };
    },

    async teamAnalytics({ id, format }) {
      return { team: await team(id), format, ...teamFigures(id, await teamMatches(playedBy(id), format)) };
    },
    async compareTeams({ a, b, format }) {
      if (a === b) throw new AppError(422, 'SAME_TEAM', 'Choose two different teams');
      const [teamA, teamB, matchesA, matchesB] = await Promise.all([team(a), team(b), teamMatches(playedBy(a), format), teamMatches(playedBy(b), format)]);
      const meetings = matchesA.filter((m) => m.teamA.id === b || m.teamB.id === b);
      const { record } = teamFigures(a, meetings);
      return {
        format, teams: [{ team: teamA, ...teamFigures(a, matchesA) }, { team: teamB, ...teamFigures(b, matchesB) }],
        headToHead: { matches: record.matches, wonByFirst: record.won, wonBySecond: record.lost, tied: record.tied, noResult: record.noResult },
      };
    },

    /** A player's figures in one format, with the last ten matches for a form chart, oldest first. */
    async playerAnalytics({ id, format }) {
      const player = await db.player.findUnique({ where: { id }, select: PLAYER });
      if (!player) throw new AppError(404, 'PLAYER_NOT_FOUND', 'Player not found');
      const args = { where: { playerId: id, innings: { match: scope({ format }) } }, include: { innings: { select: { match: { select: { id: true, scheduledStart: true } } } } } };
      const [batting, bowling] = await Promise.all([db.batterInningsStats.findMany(args), db.bowlerInningsStats.findMany(args)]);
      const matches = new Map();
      const at = ({ innings: { match } }) => matches.get(match.id) ?? matches.set(match.id, { matchId: match.id, date: match.scheduledStart, runs: null, balls: null, notOut: null, wickets: null, conceded: null }).get(match.id);
      for (const row of batting) Object.assign(at(row), { runs: row.runs, balls: row.balls, notOut: !row.isOut });
      for (const row of bowling) Object.assign(at(row), { wickets: row.wickets, conceded: row.runsConceded });
      return { player, format, ...playerFigures(batting, bowling), form: [...matches.values()].sort((x, y) => x.date - y.date || x.matchId.localeCompare(y.matchId)).slice(-10) };
    },
  };
}
