# Krikbuzz Live - data model (Phase 2)

Source of truth: `server/prisma/schema.prisma`. Migrations: `server/prisma/migrations/`. Scoring rules: [scoring.md](scoring.md).

## Ownership boundaries

| Domain | Tables | Owner | Rule |
|---|---|---|---|
| Identity | User, RefreshToken, Permission, RolePermission | Super Admin / system | Exactly four roles via the `Role` enum. Refresh tokens stored as hashes. |
| Master data | Tournament, Team, Player, Venue, TournamentTeam, Squad, SquadPlayer | Admin | Squad membership is tournament-scoped. |
| Match management | Match, MatchAssignment, MatchOfficial, Toss, PlayingXIEntry, MatchStatusHistory | Admin (assignment), Operator (readiness) | One active assignment per match. History kept. |
| Scoring | Innings, Delivery, ScoringCorrection, BatterInningsStats, BowlerInningsStats, FallOfWicket, Partnership, Scorecard, Commentary | Scoring Operator (writes), backend services | Append-only deliveries. Corrections are new rows. |
| Event infrastructure | MatchEvent, OutboxEvent, EventConsumerCheckpoint | Backend | Outbox written in the scoring transaction. |
| User features | Favorite, Notification, NotificationPreference | User (own rows only) | Ownership enforced in services. |
| AI | AIConversation, AIMessage | User (own rows only) | Separate from official tables. AI never writes scoring data. |
| Governance | AuditLog, PlatformConfiguration | Super Admin | AuditLog is append-only. |

## Relationship summary

- Tournament 1—N Match; Tournament N—N Team via TournamentTeam; Tournament 1—N Squad (one per team).
- Squad N—N Player via SquadPlayer.
- Match: two teams (`teamAId`, `teamBId`, must differ), one Venue, one optional Toss, 0..N MatchAssignment, 0..N PlayingXIEntry, 1..2 Innings.
- Innings 1—N Delivery. `(inningsId, sequence)` is unique, so the sequence is gap-free and replayable.
- Delivery 0..1 ScoringCorrection; a correction Delivery references the original through `correctsDeliveryId`.
- Innings 1—1 Scorecard; 1—N BatterInningsStats, BowlerInningsStats, FallOfWicket, Partnership, Commentary.
- Match 1—N MatchEvent and OutboxEvent, both keyed by `(matchId, sequence)`.

## Integrity rules

Enforced in the schema (Prisma):
- Unique: user email, refresh token hash, `(matchId, number)` for innings, `(inningsId, sequence)` for deliveries, idempotency key on deliveries, `(tournamentId, teamId)` for squads, `(matchId, sequence)` for events.
- Foreign keys use `onDelete: Restrict` on historical data. Only sessions, preferences, favorites and notifications cascade.

Enforced in the migration SQL (hand-written CHECKs, partial indexes and triggers):
- `match_teams_distinct`: teamAId ≠ teamBId.
- `match_winner_is_participant`: winner is one of the two teams.
- `innings_batting_bowling_distinct`, `innings_number_positive`, `innings_target_positive`.
- `delivery_sequence_positive`, `delivery_over_nonnegative`, `delivery_ball_positive`, `delivery_runs_nonnegative`.
- `delivery_extra_legality`: wides and no-balls cannot be legal deliveries.
- `delivery_dismissal_consistency`: dismissal type and dismissed player are both set or both null.
- `delivery_not_self_correction`.
- `favorite_single_target`, plus partial unique indexes for one favorite per user per target. Plain UNIQUE constraints do not stop duplicate rows with NULL columns.
- `match_assignment_one_active`: partial unique index allowing one active assignment per match.
- `team_country_code_format`: three uppercase letters.
- Append-only triggers on `Delivery`, `ScoringCorrection`, `MatchEvent` and `AuditLog` that reject UPDATE and DELETE.
- `delivery_non_ball`, `delivery_penalty_non_ball`: an event between balls carries no ball data, and penalty runs are always such an event.
- `delivery_no_ball_runs_type`: extra runs off a no-ball say whether they were byes or leg byes.
- `delivery_correction_type` and a unique `correctsDeliveryId`: a correction says what it does, and a row is corrected at most once.

Enforced in the service layer (scoring rules since Phase 6):
- A playing XI has exactly 11 players from the team's squad, before a match can become READY.
- Toss winner and batting team are participants of the match.
- Operator is assigned to the match before scoring.
- Target is set when the second innings starts. Penalty runs and first-innings corrections can move it.
- Idempotency-key replay returns the original result.

## Deletion and archival

- Matches, innings, deliveries and events are never deleted. Their foreign keys use `Restrict`.
- Corrections are new rows. Original deliveries are never edited.
- Sessions can be deleted. Audit rows survive user deletion (`actorId` becomes null).

## Verification

Constraint behaviour (rejected inserts, triggers blocking updates) is tested against PostgreSQL in `tests/db.constraints.test.js`. It runs when `TEST_DATABASE_URL` points to a disposable database.

## Concurrency rules (Phase 5)

- Every transaction that changes a match locks the match row first, then the operator row if it needs one. Lock waits are
  limited to 2 seconds and end in a 409 (`MATCH_BUSY`, `OPERATOR_BUSY` or `RESOURCE_BUSY`) with nothing written.
- A write is retried only if its transaction never started. If the connection fails after it started, the response is a
  503 `DATABASE_OUTCOME_UNKNOWN` and the client must check the current state before trying again.
- **Known limitation:** a program that writes to `MatchAssignment` directly, without locking the match first, can deadlock
  with the service. PostgreSQL aborts one side completely (`40P01`). If that is the service's side, the API returns a 500
  and saves nothing. Requests that go through the service cannot cause this with each other.
