import { withReadRetry } from '../repositories/connectionRetry.js';
import { effectiveHistory } from '../scoring/match.js';
import { DISMISSALS } from '../scoring/rules.js';
import { DEFAULT_PREFERENCES } from './personal.service.js';

const RUN_MILESTONES = [100, 50];
const FIVE_WICKETS = 5;
/** News about play is worthless long after it happened, for example when the server was down. Results are always sent. */
const STALE_MS = 3_600_000;
const INSERT_SIZE = 1000;

const MATCH = {
  id: true, tournamentId: true, teamAId: true, teamBId: true, teamA: { select: { name: true } }, teamB: { select: { name: true } },
  tournament: { select: { name: true } }, playingXI: { select: { playerId: true, player: { select: { fullName: true } } } },
};

/**
 * Turns saved match events into notifications.
 *
 * It reads the outbox, which is written in the same transaction as the score, so no event is missed. An event is marked
 * only after its notifications were saved. A crash in between, or a second server doing the same work, repeats them, and the
 * unique key for each person and piece of news drops the copies.
 *
 * Two questions decide who is told: does this person follow the match (a team, a player in the playing XI, or the
 * tournament), and do they want this kind of news? An ordinary ball never notifies anyone.
 */
export function createMatchNotifications({ prisma, logger, now = () => new Date(), batchSize = 100 }) {
  const db = withReadRetry(prisma);
  const failed = new Set(); // Matches left out for the rest of this round, so that they cannot fill every batch.

  /** A batter reaching 50 or 100, or a bowler taking a fifth wicket, on exactly this ball. */
  async function milestoneOf(event) {
    const ball = await db.delivery.findUnique({ where: { id: event.payload.delivery.id } });
    const { inningsId, batterId, bowlerId } = ball;
    const wicket = (row) => row.dismissalType !== null && DISMISSALS[row.dismissalType].bowler;
    if (ball.batterRuns === 0 && !wicket(ball)) return null;
    // The stored totals rule out nearly every ball without reading the whole innings.
    const [bat, bowl] = await Promise.all([
      ball.batterRuns > 0 && db.batterInningsStats.findFirst({ where: { inningsId, playerId: batterId, runs: { gte: RUN_MILESTONES.at(-1) } } }),
      wicket(ball) && db.bowlerInningsStats.findFirst({ where: { inningsId, playerId: bowlerId, wickets: { gte: FIVE_WICKETS } } }),
    ]);
    if (!bat && !bowl) return null;
    // Later balls may be stored already, so the figures are taken as they stood after this one.
    const rows = effectiveHistory(await db.delivery.findMany({ where: { inningsId, sequence: { lte: ball.sequence } } }));
    const runs = rows.filter((r) => r.batterId === batterId).reduce((total, r) => total + r.batterRuns, 0);
    const reached = bat && RUN_MILESTONES.find((mark) => runs >= mark && runs - ball.batterRuns < mark);
    if (reached) return { playerId: batterId, key: `${inningsId}:${batterId}:runs${reached}`, text: `reached ${reached} runs` };
    if (bowl && rows.filter((r) => r.bowlerId === bowlerId && wicket(r)).length === FIVE_WICKETS) {
      return { playerId: bowlerId, key: `${inningsId}:${bowlerId}:wickets${FIVE_WICKETS}`, text: `has taken ${FIVE_WICKETS} wickets` };
    }
    return null;
  }

  /** What an event is news of, or null. `wants` is the preference that covers it. */
  async function newsOf(event, match) {
    const { state } = event.payload;
    const fixture = `${match.teamA.name} v ${match.teamB.name}`;
    if (event.eventType === 'MATCH_ENDED') return { key: 'result', type: 'MATCH_RESULT', wants: 'matchResult', title: `Result: ${fixture}`, body: `${state.result.summary}.` };
    if (now() - event.createdAt > STALE_MS) return null;
    if (event.eventType === 'INNINGS_STARTED' && state.innings.length === 1) {
      return { key: 'start', type: 'MATCH_STARTED', wants: 'matchStart', title: `${fixture} has started`, body: `Follow it live in the ${match.tournament.name}.` };
    }
    if (event.eventType === 'INNINGS_COMPLETED' && state.status === 'INNINGS_BREAK') {
      const [first] = state.innings;
      const team = first.battingTeamId === match.teamAId ? match.teamA : match.teamB;
      return { key: 'break', type: 'INNINGS_BREAK', wants: 'liveRelevant', title: `Innings break: ${fixture}`, body: `${team.name} made ${first.total}/${first.wickets} in ${first.overs} overs.` };
    }
    if (event.eventType === 'DELIVERY_RECORDED') {
      const milestone = await milestoneOf(event);
      if (!milestone) return null;
      const name = match.playingXI.find((p) => p.playerId === milestone.playerId).player.fullName;
      return { key: milestone.key, type: 'PLAYER_MILESTONE', wants: 'liveRelevant', playerId: milestone.playerId, title: `${name} ${milestone.text}`, body: `${fixture}, ${match.tournament.name}.` };
    }
    return null;
  }

  async function recipientsOf(news, match) {
    const follows = await db.favorite.findMany({
      where: {
        user: { role: 'USER', status: 'ACTIVE' },
        OR: [{ teamId: { in: [match.teamAId, match.teamBId] } }, { playerId: { in: match.playingXI.map((p) => p.playerId) } }, { tournamentId: match.tournamentId }],
      },
      select: { userId: true, targetType: true, playerId: true, user: { select: { notificationPreference: true } } },
    });
    const people = new Set();
    for (const { userId, targetType, playerId, user } of follows) {
      const wants = user.notificationPreference ?? DEFAULT_PREFERENCES;
      const counts = { TEAM: wants.favoriteTeam, PLAYER: wants.favoritePlayer, TOURNAMENT: true }[targetType];
      // A milestone is always news to those who follow that player, and a big moment to everyone else.
      const ownPlayer = targetType === 'PLAYER' && playerId === news.playerId;
      if (counts && (wants[news.wants] || ownPlayer)) people.add(userId);
    }
    return [...people];
  }

  async function handle(event) {
    const match = await db.match.findUnique({ where: { id: event.matchId }, select: MATCH });
    const news = await newsOf(event, match);
    if (news) {
      const { key, type, title, body } = news;
      const rows = (await recipientsOf(news, match)).map((userId) => ({ userId, type, title, body, matchId: match.id, dedupeKey: `match:${match.id}:${key}` }));
      for (let i = 0; i < rows.length; i += INSERT_SIZE) await prisma.notification.createMany({ data: rows.slice(i, i + INSERT_SIZE), skipDuplicates: true });
    }
    await prisma.outboxEvent.updateMany({ where: { id: event.id, notifiedAt: null }, data: { notifiedAt: now() } });
  }

  return {
    /** Handles one batch, in order for each match. A match that fails waits for the next try without holding up the others. */
    async step() {
      try {
        const events = await db.outboxEvent.findMany({ where: { notifiedAt: null, matchId: { notIn: [...failed] } }, orderBy: [{ matchId: 'asc' }, { sequence: 'asc' }], take: batchSize });
        for (const event of events) {
          if (failed.has(event.matchId)) continue;
          try {
            await handle(event);
          } catch (error) {
            failed.add(event.matchId);
            logger?.warn({ scope: 'notifications', errorName: error.name, code: error.code, matchId: event.matchId }, 'match notifications not sent yet');
          }
        }
        const more = events.length === batchSize;
        const result = { worked: events.length > 0, more, failed: !more && failed.size > 0 };
        if (!more) failed.clear();
        return result;
      } catch (error) {
        logger?.warn({ scope: 'notifications', errorName: error.name, code: error.code }, 'match events could not be read');
        return { worked: false, more: true, failed: true };
      }
    },
  };
}
