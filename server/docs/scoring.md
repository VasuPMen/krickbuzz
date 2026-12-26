# Krikbuzz Live - official scoring (Phases 6 and 7)

| File | Job |
|---|---|
| `src/scoring/rules.js` | Fixed rules, and the checks one event must pass on its own |
| `src/scoring/engine.js` | One innings: state in, event in, new state out |
| `src/scoring/match.js` | Rebuilds innings and match from history; decides target and result |
| `src/scoring/records.js` | Turns events into rows and state into statistics rows |
| `src/scoring/view.js` | What the scoring screen shows: scorecard, overs, commentary and allowed choices |
| `src/services/scoring.service.js` | Transactions, locking, permissions, corrections and audit |
| `src/routes/scoring.routes.js` | The operator API |

`src/scoring/` is pure: no database, clock, randomness or network. The same history always gives the same score.
Every saved change also produces a live event: see [live-updates.md](live-updates.md).

## Operator API

All paths start with `/api/scoring` and need a signed-in Scoring Operator who is assigned to the match. Anyone else gets the same 403,
whether or not the match exists, and the attempt is audited.

| Request | Purpose |
|---|---|
| `GET /matches` | Matches assigned to this operator |
| `GET /matches/:matchId` | Match, score, scorecards, and who and what may come next |
| `GET /matches/:matchId/readiness` | What is still missing before scoring can start |
| `POST /matches/:matchId/innings` | Start the match, or the second innings. Needs both openers and the bowler |
| `POST .../innings/:inningsId/deliveries` | Record one event |
| `POST .../innings/:inningsId/corrections` | Correct one or more events, with a reason |
| `GET .../innings/:inningsId/history` | Every recorded event, including corrected ones |
| `POST .../innings/:inningsId/complete` | Confirm that the innings is over |
| `POST /matches/:matchId/complete` | Finish the match with the result the score decides |
| `POST /matches/:matchId/end-early` | End a match that cannot go on, with a reason |

The screen is at `/scoring` in the client. It shows what the server sends and never works out a score. A command that got no answer
blocks new ones until it has been sent again with the same key.

## Scoring event

`kind` is `BALL` (default) or `NON_BALL` for something between balls. Every event names `batterId` (striker), `nonStrikerId` and `bowlerId`.

| Field | Meaning |
|---|---|
| `batterRuns` | Runs off the bat |
| `extraType`, `extraRuns` | `WIDE`, `NO_BALL`, `BYE`, `LEG_BYE` or `PENALTY`, and **all** extra runs including the wide or no-ball itself |
| `noBallRunsType` | `BYE` or `LEG_BYE` when a no-ball has more than one extra run |
| `isBoundary` | The ball reached the boundary. Four runs that were run are not a boundary four |
| `crossings` | Times the batters crossed. Worked out from the runs unless given. Required for a run out or obstruction |
| `dismissalType`, `dismissedPlayerId`, `fielderId` | Leave `fielderId` empty for a substitute |
| `bowlerReplaced` | This bowler is finishing an over for someone who could not continue |
| `penaltyToBowling` | Five penalty runs go to the bowling side |

- **New batter:** named by the next event. After a run out they take the end the dismissed batter leaves empty after any crossing. After a catch they take the striker's end, even if the batters crossed.
- **Short run:** send the runs scored with the real `crossings`.
- **NON_BALL events:** penalty runs, `TIMED_OUT`, `RETIRED_OUT`, `RETIRED_NOT_OUT`, or the non-striker run out before the ball is bowled.

## Choices worth knowing

- Balls faced include no-balls but not wides. Bowling figures count wides and no-balls as deliveries, not runs.
- A maiden is six legal balls by one bowler with nothing charged to them. Byes and leg byes do not spoil it.
- Penalty runs won while bowling go to that side's own innings: the finished one (which raises the target) or the next one.
- With one run needed, a wide or no-ball wins at once, so later runs or a wicket on that ball are refused.

## Commands

Each scoring command carries the match, the innings, `expectedVersion` and, for deliveries and corrections, an `idempotencyKey`.

- **Retry:** the same key and content returns the first result (`duplicate: true`). The same key with other content is `IDEMPOTENCY_KEY_REUSED`.
- **Old screen:** a version that is no longer current is `STALE_VERSION` with the current one. Nothing is saved.
- **Lost connection** (`DATABASE_OUTCOME_UNKNOWN`): send the same command again with the same key.

## Corrections

A correction adds a row that replaces or reverses an earlier one; the original is never changed. It keeps the original's place in
the order, and the whole match is recalculated. If a later ball would become impossible, it is refused with `CORRECTION_CONFLICT`
and names that ball. One command can correct up to 50 events together. Corrections are possible until the match is completed.

`findStatisticsMismatches(matchId)` compares the stored statistics with a fresh rebuild from the history.

## Not supported

- Reduced overs, revised targets (DLS) and Super Overs.
- An over the umpire miscounted. The engine always needs six legal balls.
- Concussion or other replacement players who bat or bowl. Only the playing XI can.
- Adding a missed ball in the middle: reverse the later balls and record them again.
