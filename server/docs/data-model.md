# Krikbuzz Live - data model (Phase 2)

Source of truth: `server/prisma/schema.prisma`. Migration: `server/prisma/migrations/20261225080000_phase2_domain/`.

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
- Append-only triggers on `Delivery`, `MatchEvent` and `AuditLog` that reject UPDATE and DELETE.

Enforced in the service layer (not yet built, Phases 5 to 7):
- A playing XI has exactly 11 players from the team's squad, before a match can become READY.
- Toss winner and batting team are participants of the match.
- Operator is assigned to the match before scoring.
- Target is set only when the second innings starts.
- Idempotency-key replay returns the original result.

## Deletion and archival

- Matches, innings, deliveries and events are never deleted. Their foreign keys use `Restrict`.
- Corrections are new rows. Original deliveries are never edited.
- Sessions can be deleted. Audit rows survive user deletion (`actorId` becomes null).

## Not yet verified

No database has been used for this phase. Constraint behaviour (rejected inserts, triggers blocking updates) still needs a run against a disposable test database.
