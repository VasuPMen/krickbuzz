import crypto from 'node:crypto';
import { AppError } from '../utils/AppError.js';
import { runSafeTransaction, withReadRetry } from '../repositories/connectionRetry.js';
import { LOCK_WAIT_MS } from './adminOps.service.js';
import { FORMAT_RULES, ScoringError, normalizeEvent } from '../scoring/rules.js';
import { needsBatter } from '../scoring/engine.js';
import { describeInnings, effectiveHistory, replayMatch, resultText } from '../scoring/match.js';
import { deriveTables, eventContent, isLegalBall, sameEvent } from '../scoring/records.js';
import { DISMISSAL_DETAILS, commentary, eventLabel, historyView, inningsView, nextChoices, publicCommentary, publicState } from '../scoring/view.js';
import { saveEvent } from '../realtime/events.js';
import {
  completeInningsCommandSchema, completeMatchCommandSchema, correctionCommandSchema, deliveryCommandSchema,
  endMatchEarlyCommandSchema, startInningsCommandSchema,
} from '../validators/scoring.validators.js';

const MATCH_SCOPE = {
  toss: true,
  tournament: { select: { id: true, name: true } },
  venue: { select: { name: true, city: true, country: true } },
  teamA: { select: { id: true, name: true } },
  teamB: { select: { id: true, name: true } },
  playingXI: { include: { player: { select: { id: true, fullName: true } } }, orderBy: [{ battingPosition: 'asc' }, { playerId: 'asc' }] },
  innings: { orderBy: { number: 'asc' }, include: { deliveries: { orderBy: { sequence: 'asc' } } } },
};

const conflict = (code, message, details) => new AppError(409, code, message, details);
/** How many rebuilt public matches to keep in memory. */
const PUBLIC_VIEWS = 50;
const PUBLIC_VIEW_MS = 60_000;
const isLockTimeout = (error) => error?.code === 'P2010' && error?.meta?.code === '55P03';

/**
 * Official scoring (Phase 6). The scoring engine decides every score and result; this service stores them.
 *
 * Every command runs in one transaction that locks the match row first and the operator row second, the order used
 * everywhere else. While the lock is held the whole match is rebuilt from its delivery history, so a decision never
 * rests on a stale or stored total. A stale `expectedVersion` is refused, and a repeated idempotency key returns the
 * first result without scoring again. Deliveries are only ever added; statistics tables are derived from them.
 */
export function createScoringService({ prisma, audit, now = () => new Date(), newId = () => crypto.randomUUID(), onRetry, onSaved }) {
  const db = withReadRetry(prisma, { onRetry });
  const publicViews = new Map(); // matchId -> { key, view, at }, oldest first

  /** Runs `body` with the match and operator locked, after checking that this operator may score this match. */
  async function scoringTransaction({ actor, matchId, action, requestId }, body) {
    let denied = null;
    try {
      const saved = await runSafeTransaction(prisma, async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${LOCK_WAIT_MS}ms'`);
        await lock(() => tx.$queryRaw`SELECT id FROM "Match" WHERE id = ${matchId} FOR UPDATE`, 'MATCH_BUSY', 'match');
        const assignment = await tx.matchAssignment.findFirst({ where: { matchId, active: true } });
        denied = 'not_assigned';
        if (!actor?.id || assignment?.operatorId !== actor.id) throw forbidden();
        // Shared lock: an Admin cannot suspend this operator between this check and the commit.
        await lock(() => tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`, 'OPERATOR_BUSY', 'operator');
        const operator = await tx.user.findUnique({ where: { id: actor.id } });
        denied = 'not_an_active_operator';
        if (operator?.role !== 'SCORING_OPERATOR' || operator.status !== 'ACTIVE') throw forbidden();
        denied = null;
        const match = await tx.match.findUnique({ where: { id: matchId }, include: MATCH_SCOPE });
        return body(tx, match);
      }, { onRetry });
      // Only now is the change committed, so only now may anyone be told about it.
      if (!saved.duplicate) onSaved?.(matchId);
      return saved;
    } catch (error) {
      if (denied && error instanceof AppError && error.statusCode === 403) {
        await audit.record({
          actorId: actor?.id ?? null, action, targetType: 'Match', targetId: matchId, result: 'DENIED', requestId, after: { reason: denied },
        });
      }
      throw toAppError(error);
    }
  }

  // The same answer whether or not the match exists, so an operator learns nothing about other matches.
  const forbidden = () => new AppError(403, 'FORBIDDEN', 'You are not assigned to score this match');

  async function lock(statement, code, name) {
    try {
      await statement();
    } catch (error) {
      if (isLockTimeout(error)) throw conflict(code, `The ${name} is being changed by another request. Try again shortly.`);
      throw error;
    }
  }

  function toAppError(error) {
    if (error instanceof ScoringError) return new AppError(422, error.code, error.message, error.details);
    // The match lock already serialises one match. This covers one key used for two matches at the same moment.
    if (error?.code === 'P2002' && error.meta?.modelName === 'Delivery' && error.meta.target?.includes('idempotencyKey')) return keyReused();
    return error;
  }
  const keyReused = () => conflict('IDEMPOTENCY_KEY_REUSED', 'This idempotency key was already used for a different action');

  const teamName = (match, teamId) => (match.teamA.id === teamId ? match.teamA : match.teamB).name;
  const xiOf = (match, teamId) => match.playingXI.filter((p) => p.teamId === teamId).map((p) => p.playerId);
  const names = (match) => {
    const byId = new Map(match.playingXI.map((p) => [p.playerId, p.player.fullName]));
    return (playerId) => byId.get(playerId) ?? 'unknown';
  };

  function battingFirst(match) {
    if (match.innings.length > 0) return match.innings[0].battingTeamId;
    if (!match.toss) throw conflict('MATCH_NOT_READY', 'The toss has not been recorded');
    const { winnerTeamId, decision } = match.toss;
    if (decision === 'BAT') return winnerTeamId;
    return winnerTeamId === match.teamAId ? match.teamBId : match.teamAId;
  }

  /** The batting and bowling sides of an innings. The toss decides them, never the operator. */
  function sidesFor(match, number) {
    const firstId = battingFirst(match);
    const secondId = firstId === match.teamAId ? match.teamBId : match.teamAId;
    return number === 1 ? { battingTeamId: firstId, bowlingTeamId: secondId } : { battingTeamId: secondId, bowlingTeamId: firstId };
  }

  /** What must be in place before scoring starts. The caller has already checked the assignment. */
  function readinessOf(match) {
    return {
      playingXI: [match.teamAId, match.teamBId].every((teamId) => xiOf(match, teamId).length === 11),
      toss: Boolean(match.toss),
      markedReady: match.status === 'READY',
    };
  }

  /** Rebuilds the match from its history. `rowsFor` lets a caller try out history that is not stored yet. */
  function replay(match, { rowsFor = (innings) => innings.deliveries, only = match.innings } = {}) {
    const { battingTeamId: first, bowlingTeamId: second } = sidesFor(match, 1);
    return replayMatch({
      rules: FORMAT_RULES[match.format],
      first: { teamId: first, xi: xiOf(match, first) },
      second: { teamId: second, xi: xiOf(match, second) },
      innings: only.map((innings) => ({ rows: rowsFor(innings), closed: innings.endReason === 'NO_BATTER_AVAILABLE' })),
    });
  }

  const tablesOf = (match, replayed) => replayed.innings.map((entry, i) => deriveTables(entry, match.innings[i].id, names(match)));

  function findInnings(match, inningsId) {
    const index = match.innings.findIndex((i) => i.id === inningsId);
    if (index < 0) throw new AppError(404, 'INNINGS_NOT_FOUND', 'Innings not found in this match');
    return index;
  }

  function assertVersion(current, expected, lastSequence) {
    if (current !== expected) {
      throw conflict('STALE_VERSION', 'The score has changed since you last loaded it. Reload and try again.', {
        currentVersion: current, ...(lastSequence === undefined ? {} : { lastSequence }),
      });
    }
  }

  /**
   * Saves the live event for a change, in the same transaction. Its sequence is the new match version, which rises by one
   * for every change, so a match's events have no gaps.
   */
  async function announce(tx, match, type, replayed, { status = match.status, inningsId = null, result = replayed.result, ...details } = {}) {
    const nameOf = names(match);
    const named = result && { ...result, summary: resultText(result, result.winnerTeamId && teamName(match, result.winnerTeamId)) };
    await saveEvent(tx, {
      id: newId(), matchId: match.id, sequence: match.version + 1, type, inningsId, createdAt: now(),
      payload: { ...details, state: publicState(status, replayed, match.innings.map((i) => i.id), nameOf, named) },
    });
  }

  async function changeStatus(tx, match, toStatus, actor, reason, data = {}) {
    await tx.match.update({ where: { id: match.id }, data: { ...data, status: toStatus, version: { increment: 1 } } });
    if (toStatus !== match.status) {
      await tx.matchStatusHistory.create({
        data: { matchId: match.id, fromStatus: match.status, toStatus, changedById: actor.id, reason },
      });
    }
  }

  const view = (replayed, index, innings) => ({
    inningsId: innings.id, number: index + 1, version: innings.version, lastSequence: innings.lastSequence,
    status: innings.status, ...describeInnings(replayed.innings[index]),
  });

  /** Stores the statistics rows that changed. Used after one new event, which can only add or grow rows. */
  async function saveChanges(tx, before, after) {
    const changed = (rows, old, key) => {
      const previous = new Map(old.map((row) => [row[key], JSON.stringify(row)]));
      return rows.filter((row) => previous.get(row[key]) !== JSON.stringify(row));
    };
    const { inningsId } = after.scorecard;
    if (JSON.stringify(before.scorecard) !== JSON.stringify(after.scorecard)) {
      await tx.scorecard.upsert({ where: { inningsId }, create: after.scorecard, update: after.scorecard });
    }
    for (const row of changed(after.batters, before.batters, 'playerId')) {
      await tx.batterInningsStats.upsert({ where: { inningsId_playerId: { inningsId, playerId: row.playerId } }, create: row, update: row });
    }
    for (const row of changed(after.bowlers, before.bowlers, 'playerId')) {
      await tx.bowlerInningsStats.upsert({ where: { inningsId_playerId: { inningsId, playerId: row.playerId } }, create: row, update: row });
    }
    for (const row of changed(after.partnerships, before.partnerships, 'ordinal')) {
      await tx.partnership.upsert({ where: { inningsId_ordinal: { inningsId, ordinal: row.ordinal } }, create: row, update: row });
    }
    const wickets = changed(after.fallOfWickets, before.fallOfWickets, 'wicketNumber');
    if (wickets.length > 0) await tx.fallOfWicket.createMany({ data: wickets });
  }

  /** Replaces every statistics row of an innings. Used after a correction, which can remove rows too. */
  async function rebuild(tx, tables) {
    const { inningsId } = tables.scorecard;
    const where = { inningsId };
    await tx.fallOfWicket.deleteMany({ where });
    await tx.partnership.deleteMany({ where });
    await tx.batterInningsStats.deleteMany({ where });
    await tx.bowlerInningsStats.deleteMany({ where });
    await tx.scorecard.upsert({ where, create: tables.scorecard, update: tables.scorecard });
    await tx.batterInningsStats.createMany({ data: tables.batters });
    await tx.bowlerInningsStats.createMany({ data: tables.bowlers });
    await tx.partnership.createMany({ data: tables.partnerships });
    await tx.fallOfWicket.createMany({ data: tables.fallOfWickets });
  }

  /** The target an innings is chasing, or null. Rebuilt each time, because penalty runs and corrections can move it. */
  const targetOf = (replayed, index) => replayed.innings[index].state.target;

  return {
    /** Starts the first innings of a READY match, or the second after the break. The toss decides who bats. */
    async startInnings({ actor, input, requestId }) {
      const command = startInningsCommandSchema.parse(input);
      return scoringTransaction({ actor, matchId: command.matchId, action: 'INNINGS_START', requestId }, async (tx, match) => {
        assertVersion(match.version, command.expectedVersion);
        const number = match.innings.length + 1;
        if (match.status !== (number === 1 ? 'READY' : 'INNINGS_BREAK') || number > 2) {
          throw conflict('INNINGS_CANNOT_START', 'An innings can start only in a READY match or during the innings break');
        }
        if (!readinessOf(match).playingXI) throw conflict('MATCH_NOT_READY', 'Both teams need a playing XI of 11 players');
        const { battingTeamId, bowlingTeamId } = sidesFor(match, number);
        const batting = xiOf(match, battingTeamId);
        const { strikerId, nonStrikerId, bowlerId } = command;
        if (strikerId === nonStrikerId || !batting.includes(strikerId) || !batting.includes(nonStrikerId) || !xiOf(match, bowlingTeamId).includes(bowlerId)) {
          throw new AppError(422, 'INVALID_OPENERS', 'Choose two different batters and a bowler from the playing XIs');
        }
        const row = {
          id: newId(), matchId: match.id, number, status: 'IN_PROGRESS', startedAt: now(), version: 0, lastSequence: 0, target: null, endReason: null,
          battingTeamId, bowlingTeamId,
        };
        const next = { ...match, innings: [...match.innings, { ...row, deliveries: [] }] };
        const replayed = replay(next);
        row.target = targetOf(replayed, number - 1);
        await tx.innings.create({ data: row });
        await rebuild(tx, tablesOf(next, replayed)[number - 1]);
        await changeStatus(tx, match, 'LIVE', actor, `innings ${number} started`);
        await announce(tx, next, 'INNINGS_STARTED', replayed, { status: 'LIVE', inningsId: row.id });
        await audit.record({
          actorId: actor.id, action: 'INNINGS_START', targetType: 'Innings', targetId: row.id, result: 'SUCCESS', requestId,
          after: { matchId: match.id, number, battingTeamId, target: row.target, strikerId, nonStrikerId, bowlerId },
        }, tx);
        return { matchVersion: match.version + 1, innings: view(replayed, number - 1, row) };
      });
    },

    /** Records one ball, or one event between balls. */
    async recordDelivery({ actor, input, requestId }) {
      const command = deliveryCommandSchema.parse(input);
      const event = checked(() => normalizeEvent(command.event));
      return scoringTransaction({ actor, matchId: command.matchId, action: 'DELIVERY_RECORD', requestId }, async (tx, match) => {
        const repeated = await tx.delivery.findUnique({ where: { idempotencyKey: command.idempotencyKey } });
        if (repeated) return repeatOf(match, command, repeated, event);

        const index = findInnings(match, command.inningsId);
        const innings = match.innings[index];
        assertVersion(innings.version, command.expectedVersion, innings.lastSequence);
        if (match.status !== 'LIVE' || innings.status !== 'IN_PROGRESS') {
          throw conflict('INNINGS_NOT_IN_PROGRESS', 'Scoring is open only while the innings is in progress');
        }
        const before = replay(match);
        const row = {
          id: newId(), inningsId: innings.id, sequence: innings.lastSequence + 1, ...event, isLegal: isLegalBall(event),
          idempotencyKey: command.idempotencyKey, correctsDeliveryId: null, correctionType: null, scoredById: actor.id,
        };
        const after = replay(match, { rowsFor: (i) => (i.id === innings.id ? [...i.deliveries, row] : i.deliveries) });
        Object.assign(row, after.innings[index].positions.get(row.id));

        const delivery = await tx.delivery.create({ data: row });
        const updated = await tx.innings.update({
          where: { id: innings.id },
          data: { version: innings.version + 1, lastSequence: row.sequence, target: targetOf(after, index) },
        });
        await tx.match.update({ where: { id: match.id }, data: { version: { increment: 1 } } });
        const [oldTables, newTables] = [tablesOf(match, before), tablesOf(match, after)];
        for (let i = 0; i < newTables.length; i += 1) await saveChanges(tx, oldTables[i], newTables[i]);
        await announce(tx, match, 'DELIVERY_RECORDED', after, {
          inningsId: innings.id,
          delivery: { id: row.id, sequence: row.sequence, over: `${row.overNumber}.${row.ballInOver}`, label: eventLabel(row), text: commentary(row, names(match)) },
        });
        return { duplicate: false, delivery, matchVersion: match.version + 1, innings: view(after, index, updated), result: after.result };
      });
    },

    /**
     * Corrects earlier events by adding rows; the originals stay as they were recorded. All corrections in one command
     * apply together, and only if the whole match still follows the rules afterwards. Possible until the match is completed.
     */
    async correctDeliveries({ actor, input, requestId }) {
      const command = correctionCommandSchema.parse(input);
      const wanted = command.corrections.map((c) => ({ ...c, event: c.event ? checked(() => normalizeEvent(c.event)) : null }));
      const keyFor = (i) => (i === 0 ? command.idempotencyKey : `${command.idempotencyKey}:${i + 1}`);
      return scoringTransaction({ actor, matchId: command.matchId, action: 'SCORING_CORRECTION', requestId }, async (tx, match) => {
        const repeated = await tx.delivery.findUnique({ where: { idempotencyKey: command.idempotencyKey } });
        if (repeated) return repeatedCorrection(match, command, repeated, wanted, keyFor);

        const index = findInnings(match, command.inningsId);
        const innings = match.innings[index];
        assertVersion(innings.version, command.expectedVersion, innings.lastSequence);
        if (match.status !== 'LIVE' && match.status !== 'INNINGS_BREAK') {
          throw conflict('MATCH_NOT_CORRECTABLE', 'A score can be corrected only until the match is completed');
        }
        const before = replay(match);
        const rows = [];
        for (const [i, correction] of wanted.entries()) {
          const original = innings.deliveries.find((d) => d.id === correction.deliveryId);
          if (!original) throw new AppError(404, 'DELIVERY_NOT_FOUND', 'The event to correct was not found in this innings');
          const newer = [...innings.deliveries, ...rows].find((d) => d.correctsDeliveryId === original.id);
          if (newer) throw conflict('ALREADY_CORRECTED', 'This event was already corrected. Correct its newest version instead.', { deliveryId: newer.id });
          const reversal = correction.action === 'REVERSE';
          const unchanged = reversal
            ? original.correctionType === 'REVERSAL'
            : original.correctionType !== 'REVERSAL' && sameEvent(original, correction.event);
          if (unchanged) throw new AppError(422, 'NOTHING_TO_CORRECT', 'The correction does not change anything');
          const content = reversal ? eventContent(original) : correction.event;
          rows.push({
            id: newId(), inningsId: innings.id, sequence: innings.lastSequence + i + 1, ...content, isLegal: isLegalBall(content),
            overNumber: original.overNumber, ballInOver: original.ballInOver, idempotencyKey: keyFor(i),
            correctsDeliveryId: original.id, correctionType: reversal ? 'REVERSAL' : 'REPLACEMENT', scoredById: actor.id,
          });
        }
        const after = replayCorrected(match, innings, rows);
        const { state, positions } = after.innings[index];
        for (const row of rows) Object.assign(row, positions.get(row.id));

        await tx.delivery.createMany({ data: rows });
        await tx.scoringCorrection.createMany({
          data: rows.map((row) => ({ originalDeliveryId: row.correctsDeliveryId, reason: command.reason, actorId: actor.id })),
        });
        // A correction can bring a finished innings back to life, for example when the tenth wicket is reversed.
        const reopened = innings.status === 'COMPLETED' && state.status === 'IN_PROGRESS';
        const updated = await tx.innings.update({
          where: { id: innings.id },
          data: {
            version: innings.version + 1, lastSequence: innings.lastSequence + rows.length, target: targetOf(after, index),
            ...(reopened ? { status: 'IN_PROGRESS', completedAt: null, endReason: null } : {}),
            ...(innings.status === 'COMPLETED' && !reopened ? { endReason: state.endReason } : {}),
          },
        });
        const second = match.innings[1];
        if (index === 0 && second) {
          await tx.innings.update({ where: { id: second.id }, data: { version: second.version + 1, target: targetOf(after, 1) } });
        }
        const tables = tablesOf(match, after);
        for (const table of tables) await rebuild(tx, table);
        if (reopened && match.status === 'INNINGS_BREAK') await changeStatus(tx, match, 'LIVE', actor, `innings ${index + 1} reopened by a correction`);
        else await tx.match.update({ where: { id: match.id }, data: { version: { increment: 1 } } });
        await announce(tx, match, 'SCORE_CORRECTED', after, {
          inningsId: innings.id, status: reopened ? 'LIVE' : match.status, corrects: rows.map((r) => r.correctsDeliveryId),
        });

        const score = (replayed) => replayed.innings.map((entry) => { const d = describeInnings(entry); return `${d.total}/${d.wickets} (${d.overs})`; });
        await audit.record({
          actorId: actor.id, action: 'SCORING_CORRECTION', targetType: 'Innings', targetId: innings.id, result: 'SUCCESS', requestId,
          before: { score: score(before), events: rows.map((r) => pick(innings.deliveries.find((d) => d.id === r.correctsDeliveryId))) },
          after: { score: score(after), reason: command.reason, reopened, events: rows.map(pick) },
        }, tx);
        return {
          duplicate: false, matchVersion: match.version + 1, innings: view(after, index, updated), result: after.result,
          corrections: rows.map((r) => ({ id: r.id, sequence: r.sequence, correctsDeliveryId: r.correctsDeliveryId, correctionType: r.correctionType })),
        };
      });
    },

    /** Confirms that an innings is over. The engine decides that; `noBatterAvailable` covers a side that cannot replace a batter. */
    async completeInnings({ actor, input, requestId }) {
      const command = completeInningsCommandSchema.parse(input);
      return scoringTransaction({ actor, matchId: command.matchId, action: 'INNINGS_COMPLETE', requestId }, async (tx, match) => {
        const index = findInnings(match, command.inningsId);
        const innings = match.innings[index];
        assertVersion(innings.version, command.expectedVersion, innings.lastSequence);
        if (match.status !== 'LIVE' || innings.status !== 'IN_PROGRESS') {
          throw conflict('INNINGS_NOT_IN_PROGRESS', 'Only an innings in progress can be completed');
        }
        let replayed = replay(match);
        let { state } = replayed.innings[index];
        if (state.status !== 'COMPLETED' && command.noBatterAvailable && needsBatter(state)) {
          const closing = { ...match, innings: match.innings.map((i) => (i.id === innings.id ? { ...i, endReason: 'NO_BATTER_AVAILABLE' } : i)) };
          replayed = replay(closing);
          ({ state } = replayed.innings[index]);
        }
        if (state.status !== 'COMPLETED') throw conflict('INNINGS_NOT_COMPLETE', 'The innings is not over yet');
        const updated = await tx.innings.update({
          where: { id: innings.id },
          data: { status: 'COMPLETED', completedAt: now(), endReason: state.endReason, version: innings.version + 1 },
        });
        await changeStatus(tx, match, index === 0 ? 'INNINGS_BREAK' : 'LIVE', actor, `innings ${index + 1} completed`);
        await announce(tx, match, 'INNINGS_COMPLETED', replayed, { status: index === 0 ? 'INNINGS_BREAK' : 'LIVE', inningsId: innings.id });
        await audit.record({
          actorId: actor.id, action: 'INNINGS_COMPLETE', targetType: 'Innings', targetId: innings.id, result: 'SUCCESS', requestId,
          after: { total: describeInnings(replayed.innings[index]).total, wickets: state.wickets, endReason: state.endReason },
        }, tx);
        return { matchVersion: match.version + 1, innings: view(replayed, index, updated), result: replayed.result };
      });
    },

    /** Finishes the match with the result the score decides. */
    async completeMatch({ actor, input, requestId }) {
      const command = completeMatchCommandSchema.parse(input);
      return scoringTransaction({ actor, matchId: command.matchId, action: 'MATCH_COMPLETE', requestId }, async (tx, match) => {
        assertVersion(match.version, command.expectedVersion);
        const replayed = match.status === 'LIVE' ? replay(match) : { result: null };
        const { result, innings } = replayed;
        if (!result) throw conflict('MATCH_NOT_DECIDED', 'The match has no result yet');
        const second = match.innings[1];
        if (second.status !== 'COMPLETED') {
          await tx.innings.update({
            where: { id: second.id },
            data: { status: 'COMPLETED', completedAt: now(), endReason: innings[1].state.endReason, version: second.version + 1 },
          });
        }
        return finish(tx, match, replayed, actor, requestId, 'MATCH_COMPLETE', 'COMPLETED', result, 'result decided');
      });
    },

    /**
     * Ends a match that cannot be finished. The history decides which it is: abandoned if no ball was bowled,
     * otherwise no result. Refused when the score has already decided the match.
     */
    async endMatchEarly({ actor, input, requestId }) {
      const command = endMatchEarlyCommandSchema.parse(input);
      return scoringTransaction({ actor, matchId: command.matchId, action: 'MATCH_END_EARLY', requestId }, async (tx, match) => {
        assertVersion(match.version, command.expectedVersion);
        if (!['READY', 'LIVE', 'INNINGS_BREAK'].includes(match.status)) throw conflict('MATCH_NOT_OPEN', 'The match is not open');
        const replayed = match.innings.length > 0 ? replay(match) : { innings: [], result: null };
        if (replayed.result) {
          throw conflict('MATCH_ALREADY_DECIDED', 'The score has already decided this match. Complete it instead.');
        }
        const played = match.innings.some((i) => effectiveHistory(i.deliveries).some((d) => d.kind === 'BALL'));
        for (const innings of match.innings.filter((i) => i.status !== 'COMPLETED')) {
          await tx.innings.update({
            where: { id: innings.id },
            data: { status: 'COMPLETED', completedAt: now(), endReason: 'MATCH_ENDED', version: innings.version + 1 },
          });
        }
        const type = played ? 'NO_RESULT' : 'ABANDONED';
        return finish(tx, match, replayed, actor, requestId, 'MATCH_END_EARLY', type, { type, winnerTeamId: null, margin: null }, command.reason);
      });
    },

    /** The matches this operator is assigned to, with the stored score of each innings. */
    async listAssignedMatches({ actor }) {
      const matches = await db.match.findMany({
        where: { assignments: { some: { operatorId: actor.id, active: true } } },
        orderBy: { scheduledStart: 'asc' },
        select: {
          id: true, format: true, status: true, scheduledStart: true, resultSummary: true,
          teamA: MATCH_SCOPE.teamA, teamB: MATCH_SCOPE.teamB, tournament: MATCH_SCOPE.tournament, venue: MATCH_SCOPE.venue,
          innings: {
            orderBy: { number: 'asc' },
            select: { number: true, battingTeamId: true, scorecard: { select: { totalRuns: true, wickets: true, legalBalls: true } } },
          },
        },
      });
      return { items: matches };
    },

    async getReadiness({ actor, matchId, requestId }) {
      return readinessView(await assignedMatch(actor, matchId, 'MATCH_READINESS_VIEW', requestId));
    },

    /** Everything the scoring screen shows, rebuilt from the history, with the versions the next command must send. */
    async getMatch({ actor, matchId, requestId }) {
      const match = await assignedMatch(actor, matchId, 'SCORE_VIEW', requestId);
      const nameOf = names(match);
      const replayed = match.innings.length > 0 ? replay(match) : { innings: [], result: null };
      const last = replayed.innings.at(-1);
      const scoring = match.status === 'LIVE' && match.innings.at(-1).status === 'IN_PROGRESS';
      const upcoming = match.status === 'READY' || match.status === 'INNINGS_BREAK' ? sidesFor(match, match.innings.length + 1) : null;
      return {
        matchId, status: match.status, version: match.version, format: match.format, scheduledStart: match.scheduledStart,
        tournament: match.tournament, venue: match.venue, resultSummary: match.resultSummary,
        teams: [match.teamA, match.teamB].map((team) => ({
          ...team, players: match.playingXI.filter((p) => p.teamId === team.id).map((p) => ({ id: p.playerId, name: p.player.fullName })),
        })),
        toss: match.toss && { winnerTeamId: match.toss.winnerTeamId, decision: match.toss.decision },
        readiness: readinessView(match),
        startNext: upcoming && { number: match.innings.length + 1, ...upcoming },
        innings: replayed.innings.map((entry, i) => inningsView(entry, match.innings[i], match.innings[i].deliveries, nameOf)),
        next: scoring ? nextChoices(last.state) : null,
        dismissals: DISMISSAL_DETAILS,
        result: replayed.result && { ...replayed.result, summary: resultText(replayed.result, replayed.result.winnerTeamId && teamName(match, replayed.result.winnerTeamId)) },
      };
    },

    /**
     * What everyone may see of a match: score, scorecards and commentary, with corrections already applied. Many viewers ask
     * for the same match after every ball, so once play has started the rebuilt view is kept until the score changes, for a
     * minute at most. Before that, the playing XI and toss can still change without a new version.
     */
    async getPublicMatch({ matchId }) {
      const head = await db.match.findUnique({ where: { id: matchId }, select: { updatedAt: true, version: true } });
      if (!head) throw new AppError(404, 'MATCH_NOT_FOUND', 'Match not found');
      const key = `${head.version}:${head.updatedAt.getTime()}`;
      const kept = publicViews.get(matchId);
      if (kept?.key === key && Date.now() - kept.at < PUBLIC_VIEW_MS) return kept.view;
      const match = settled(await db.match.findUnique({ where: { id: matchId }, include: MATCH_SCOPE }));
      const nameOf = names(match);
      const replayed = match.innings.length > 0 ? replay(match) : { innings: [] };
      const view = {
        matchId, status: match.status, version: match.version, format: match.format, scheduledStart: match.scheduledStart,
        tournament: match.tournament, venue: match.venue, resultSummary: match.resultSummary,
        teams: [match.teamA, match.teamB].map((team) => ({
          ...team, players: match.playingXI.filter((p) => p.teamId === team.id).map((p) => ({ id: p.playerId, name: p.player.fullName })),
        })),
        toss: match.toss && { winnerTeamId: match.toss.winnerTeamId, decision: match.toss.decision },
        innings: replayed.innings.map((entry, i) => {
          const { deliveries } = match.innings[i];
          return { ...inningsView(entry, match.innings[i], deliveries, nameOf), commentary: publicCommentary(entry, deliveries, nameOf) };
        }),
      };
      publicViews.delete(matchId);
      if (match.innings.length > 0) publicViews.set(matchId, { key, view, at: Date.now() });
      if (publicViews.size > PUBLIC_VIEWS) publicViews.delete(publicViews.keys().next().value);
      return view;
    },

    /** The full history of an innings, including rows that were later corrected. */
    async getHistory({ actor, matchId, inningsId, requestId }) {
      const match = await assignedMatch(actor, matchId, 'SCORE_VIEW', requestId);
      const index = findInnings(match, inningsId);
      const { deliveries } = match.innings[index];
      const corrections = await db.scoringCorrection.findMany({ where: { originalDelivery: { inningsId } } });
      const reasons = new Map(corrections.map((c) => [c.originalDeliveryId, c.reason]));
      return { inningsId, version: match.innings[index].version, items: historyView(replay(match).innings[index], deliveries, names(match), reasons) };
    },

    /** Compares the stored statistics with a fresh rebuild from the history. An empty list means they agree. */
    async findStatisticsMismatches(matchId) {
      const match = settled(await db.match.findUnique({ where: { id: matchId }, include: MATCH_SCOPE }));
      if (!match || match.innings.length === 0) return [];
      const mismatches = [];
      for (const expected of tablesOf(match, replay(match))) {
        const { inningsId } = expected.scorecard;
        const where = { inningsId };
        const stored = {
          scorecard: [await db.scorecard.findUnique({ where })],
          batters: await db.batterInningsStats.findMany({ where }),
          bowlers: await db.bowlerInningsStats.findMany({ where }),
          fallOfWickets: await db.fallOfWicket.findMany({ where }),
          partnerships: await db.partnership.findMany({ where }),
        };
        const comparable = { ...expected, scorecard: [expected.scorecard] };
        for (const [table, rows] of Object.entries(comparable)) {
          const fields = rows[0] ? Object.keys(rows[0]).sort() : [];
          const text = (list) => list.map((row) => JSON.stringify(fields.map((f) => row?.[f] ?? null))).sort().join('\n');
          if (rows.length !== stored[table].length || text(rows) !== text(stored[table])) mismatches.push({ inningsId, table });
        }
      }
      return mismatches;
    },
  };

  // ---- Helpers used inside the commands -----------------------------------------------------

  /** Reads a match for its assigned operator. Anyone else gets the same refusal, whether or not the match exists. */
  async function assignedMatch(actor, matchId, action, requestId) {
    const assignment = await db.matchAssignment.findFirst({ where: { matchId, active: true } });
    if (!actor?.id || assignment?.operatorId !== actor.id) {
      await audit.record({
        actorId: actor?.id ?? null, action, targetType: 'Match', targetId: matchId, result: 'DENIED', requestId, after: { reason: 'not_assigned' },
      });
      throw forbidden();
    }
    return settled(await db.match.findUnique({ where: { id: matchId }, include: MATCH_SCOPE }));
  }

  function readinessView(match) {
    const checks = readinessOf(match);
    return { ready: Object.values(checks).every(Boolean), checks };
  }

  function checked(run) {
    try {
      return run();
    } catch (error) {
      throw toAppError(error);
    }
  }

  function pick(row) {
    return {
      id: row.id, sequence: row.sequence, correctionType: row.correctionType ?? null,
      ...Object.fromEntries(Object.entries(eventContent(row)).filter(([, value]) => value !== null && value !== false)),
    };
  }

  /** A retry of a command that was already saved: the original result, rebuilt as it was at that moment. */
  function repeatOf(match, command, stored, event) {
    const innings = match.innings.find((i) => i.id === stored.inningsId);
    const same = innings && stored.inningsId === command.inningsId && !stored.correctsDeliveryId && sameEvent(stored, event);
    if (!same) throw keyReused();
    return { duplicate: true, delivery: stored, ...stateAt(match, innings, stored.sequence) };
  }

  function repeatedCorrection(match, command, stored, wanted, keyFor) {
    const innings = match.innings.find((i) => i.id === stored.inningsId);
    const rows = innings && innings.id === command.inningsId
      ? innings.deliveries.filter((d) => d.idempotencyKey === command.idempotencyKey || d.idempotencyKey.startsWith(`${command.idempotencyKey}:`)) : [];
    const same = rows.length === wanted.length && rows.every((row, i) => row.idempotencyKey === keyFor(i)
      && row.correctsDeliveryId === wanted[i].deliveryId
      && row.correctionType === (wanted[i].action === 'REVERSE' ? 'REVERSAL' : 'REPLACEMENT')
      && (wanted[i].event === null || sameEvent(row, wanted[i].event)));
    if (!same) throw keyReused();
    return {
      duplicate: true, ...stateAt(match, innings, rows.at(-1).sequence),
      corrections: rows.map((r) => ({ id: r.id, sequence: r.sequence, correctsDeliveryId: r.correctsDeliveryId, correctionType: r.correctionType })),
    };
  }

  function stateAt(match, innings, sequence) {
    const index = match.innings.indexOf(innings);
    const upTo = match.innings.slice(0, index + 1);
    const replayed = replay(match, {
      only: upTo, rowsFor: (i) => (i.id === innings.id ? i.deliveries.filter((d) => d.sequence <= sequence) : i.deliveries),
    });
    return { innings: { ...describeInnings(replayed.innings[index]), inningsId: innings.id, number: index + 1, lastSequence: sequence }, result: replayed.result };
  }

  function replayCorrected(match, innings, rows) {
    try {
      return replay(match, { rowsFor: (i) => (i.id === innings.id ? [...i.deliveries, ...rows] : i.deliveries) });
    } catch (error) {
      if (!(error instanceof ScoringError)) throw error;
      // Name the event that no longer fits, so the operator can include it in the same correction.
      const own = rows.some((row) => row.id === error.at?.deliveryId);
      const where = error.at && !own ? { conflictsWith: error.at } : {};
      throw conflict('CORRECTION_CONFLICT', `The match would no longer follow the rules: ${error.message}`, { rule: error.code, ...where, ...error.details });
    }
  }

  async function finish(tx, match, replayed, actor, requestId, action, status, result, reason) {
    const summary = resultText(result, result.winnerTeamId ? teamName(match, result.winnerTeamId) : null);
    await changeStatus(tx, match, status, actor, reason, { resultType: result.type, winnerTeamId: result.winnerTeamId, resultSummary: summary });
    await announce(tx, match, 'MATCH_ENDED', replayed, { status, result });
    await audit.record({
      actorId: actor.id, action, targetType: 'Match', targetId: match.id, result: 'SUCCESS', requestId,
      before: { status: match.status }, after: { status, resultType: result.type, winnerTeamId: result.winnerTeamId, summary, reason },
    }, tx);
    return { matchVersion: match.version + 1, status, result: { ...result, summary } };
  }

  /** Outside a lock, rows committed after the innings was read are left out, so the score and its version agree. */
  function settled(match) {
    if (!match) return match;
    return { ...match, innings: match.innings.map((i) => ({ ...i, deliveries: i.deliveries.filter((d) => d.sequence <= i.lastSequence) })) };
  }
}
