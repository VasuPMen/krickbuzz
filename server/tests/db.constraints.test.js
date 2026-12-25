import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Prisma } from '@prisma/client';
import { getTestDb, closeTestDb } from './helpers/testDb.js';

// Database integration tests. They run ONLY when TEST_DATABASE_URL is set, and must point at a
// disposable database or branch. They never read DATABASE_URL, so production is never targeted.
const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

describeDb('database constraints (disposable test database)', () => {
  let db;
  const tag = `t${Date.now()}`;
  const ids = {};

  const expectDbError = (promise, pattern) =>
    expect(promise).rejects.toThrow(pattern ?? /./);

  beforeAll(async () => {
    db = getTestDb(testUrl);
    await db.$connect();

    const admin = await db.user.create({
      data: { email: `admin-${tag}@test.local`, passwordHash: 'x', displayName: 'Admin', role: 'ADMIN' },
    });
    const op = await db.user.create({
      data: { email: `op-${tag}@test.local`, passwordHash: 'x', displayName: 'Op', role: 'SCORING_OPERATOR' },
    });
    const user = await db.user.create({
      data: { email: `user-${tag}@test.local`, passwordHash: 'x', displayName: 'User', role: 'USER' },
    });
    const teamA = await db.team.create({ data: { name: `Team A ${tag}`, countryCode: 'IND' } });
    const teamB = await db.team.create({ data: { name: `Team B ${tag}`, countryCode: 'AUS' } });
    const tournament = await db.tournament.create({
      data: {
        name: `Cup ${tag}`, format: 'T20I', startDate: new Date(), endDate: new Date(), createdById: admin.id,
      },
    });
    const venue = await db.venue.create({ data: { name: `Ground ${tag}`, city: 'City', country: 'Land' } });
    const match = await db.match.create({
      data: {
        tournamentId: tournament.id, format: 'T20I', teamAId: teamA.id, teamBId: teamB.id,
        venueId: venue.id, scheduledStart: new Date(), createdById: admin.id,
      },
    });
    const player = await db.player.create({ data: { fullName: `Batter ${tag}`, role: 'BATTER', teamId: teamA.id } });
    const bowler = await db.player.create({ data: { fullName: `Bowler ${tag}`, role: 'BOWLER', teamId: teamB.id } });
    const innings = await db.innings.create({
      data: { matchId: match.id, number: 1, battingTeamId: teamA.id, bowlingTeamId: teamB.id },
    });

    Object.assign(ids, {
      admin: admin.id, op: op.id, user: user.id, teamA: teamA.id, teamB: teamB.id,
      tournament: tournament.id, venue: venue.id, match: match.id, player: player.id,
      bowler: bowler.id, innings: innings.id,
    });
  });

  afterAll(async () => {
    await closeTestDb();
  });

  const delivery = (overrides = {}) => ({
    inningsId: ids.innings,
    sequence: 1,
    overNumber: 0,
    ballInOver: 1,
    batterId: ids.player,
    nonStrikerId: ids.player,
    bowlerId: ids.bowler,
    isLegal: true,
    idempotencyKey: `key-${tag}-${Math.random()}`,
    scoredById: ids.op,
    ...overrides,
  });

  it('accepts a valid match and a valid legal delivery', async () => {
    const created = await db.delivery.create({ data: delivery({ sequence: 1 }) });
    expect(created.id).toBeTruthy();
  });

  it('rejects a match whose two teams are the same', async () => {
    await expectDbError(
      db.match.create({
        data: {
          tournamentId: ids.tournament, format: 'T20I', teamAId: ids.teamA, teamBId: ids.teamA,
          venueId: ids.venue, scheduledStart: new Date(), createdById: ids.admin,
        },
      }),
      /match_teams_distinct/,
    );
  });

  it('rejects a winner that is not one of the two teams', async () => {
    const other = await db.team.create({ data: { name: `Other ${tag}`, countryCode: 'NZL' } });
    await expectDbError(
      db.match.update({ where: { id: ids.match }, data: { winnerTeamId: other.id } }),
      /match_winner_is_participant/,
    );
  });

  it('rejects a delivery sequence of zero', async () => {
    await expectDbError(db.delivery.create({ data: delivery({ sequence: 0 }) }), /delivery_sequence_positive/);
  });

  it('rejects a duplicate sequence within one innings', async () => {
    await expectDbError(db.delivery.create({ data: delivery({ sequence: 1 }) }), /Unique constraint|unique/i);
  });

  it('rejects a legal wide', async () => {
    await expectDbError(
      db.delivery.create({ data: delivery({ sequence: 50, extraType: 'WIDE', extraRuns: 1, isLegal: true }) }),
      /delivery_extra_legality/,
    );
  });

  it('rejects a dismissal type without a dismissed player', async () => {
    await expectDbError(
      db.delivery.create({ data: delivery({ sequence: 51, dismissalType: 'BOWLED' }) }),
      /delivery_dismissal_consistency/,
    );
  });

  it('rejects a second favorite for the same user and team', async () => {
    await db.favorite.create({ data: { userId: ids.user, targetType: 'TEAM', teamId: ids.teamA } });
    await expectDbError(
      db.favorite.create({ data: { userId: ids.user, targetType: 'TEAM', teamId: ids.teamA } }),
      /favorite_unique_team|Unique constraint|unique/i,
    );
  });

  it('rejects a favorite whose target column does not match its type', async () => {
    await expectDbError(
      db.favorite.create({ data: { userId: ids.user, targetType: 'TEAM', teamId: ids.teamB, playerId: ids.player } }),
      /favorite_single_target/,
    );
  });

  it('allows only one active operator assignment per match', async () => {
    await db.matchAssignment.create({
      data: { matchId: ids.match, operatorId: ids.op, assignedById: ids.admin, active: true },
    });
    await expectDbError(
      db.matchAssignment.create({
        data: { matchId: ids.match, operatorId: ids.user, assignedById: ids.admin, active: true },
      }),
      // Partial unique indexes are reported by Prisma as a unique failure on matchId.
      /Unique constraint failed on the fields: \(`matchId`\)/,
    );
  });

  it('allows history rows once the assignment is inactive', async () => {
    const row = await db.matchAssignment.create({
      data: { matchId: ids.match, operatorId: ids.user, assignedById: ids.admin, active: false },
    });
    expect(row.id).toBeTruthy();
  });

  it('rejects a malformed country code', async () => {
    await expectDbError(db.team.create({ data: { name: `Bad ${tag}`, countryCode: 'in' } }), /team_country_code_format/);
  });

  it('blocks UPDATE on official deliveries (append-only)', async () => {
    const first = await db.delivery.findFirst({ where: { inningsId: ids.innings }, orderBy: { sequence: 'asc' } });
    await expectDbError(
      db.$executeRaw`UPDATE "Delivery" SET "batterRuns" = 6 WHERE "id" = ${first.id}`,
      /append-only/,
    );
  });

  it('blocks DELETE on audit records (append-only)', async () => {
    const entry = await db.auditLog.create({
      data: { actorId: ids.admin, action: 'TEST', targetType: 'Test', result: 'SUCCESS' },
    });
    await expectDbError(
      db.$executeRaw`DELETE FROM "AuditLog" WHERE "id" = ${entry.id}`,
      /append-only/,
    );
  });

  it('rejects an invalid Prisma enum value at the client layer', async () => {
    await expect(
      db.match.create({
        data: {
          tournamentId: ids.tournament, format: 'TEST20', teamAId: ids.teamA, teamBId: ids.teamB,
          venueId: ids.venue, scheduledStart: new Date(), createdById: ids.admin,
        },
      }),
    ).rejects.toBeInstanceOf(Prisma.PrismaClientValidationError);
  });
});
