# Krikbuzz Live - statistics and analytics (Phase 12)

All figures are read from the stored official scorecards when they are asked for. Nothing is stored separately, so they cannot drift.
Only finished matches count: completed, and no result. Live matches appear only in their own charts. T20I and ODI are never mixed.

| Figure | Definition |
|---|---|
| Batting average | Runs divided by times out. No value for a player who has never been out |
| Batting strike rate | Runs for every 100 balls faced. No-balls count as faced, wides do not |
| Highest score | `*` marks a not out innings |
| Bowling average | Runs conceded for each wicket |
| Bowling strike rate | Legal balls for each wicket |
| Economy | Runs conceded for every six legal balls |
| Team run rate | Runs for every six balls really bowled |
| Net run rate | Scoring rate minus conceding rate over a tournament's completed matches. A side bowled out counts as using all its overs |
| Points | Win 2; tie, no result or abandoned 1; loss 0 |

Rate leaderboards need a minimum, shown on the page: 1 dismissal, 20 balls faced, 24 balls bowled or 1 wicket. Change them in
`MINIMUM` in `src/services/analytics.service.js`. Equal values share a place.

| Request (under `/api/public`) | Result |
|---|---|
| `GET /matches/:id/charts` | Runs, wickets and run rate for each over |
| `GET /leaderboards?board&format&tournamentId&page&pageSize` | Ranked players |
| `GET /teams/:id/analytics?format` | Record, batting, bowling, form and recent matches |
| `GET /compare-teams?a&b&format` | Two teams side by side and against each other |
| `GET /players/:id/analytics?format` | Figures and the last ten matches |
