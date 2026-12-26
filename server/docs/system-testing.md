# Krikbuzz Live - whole-system testing (Phase 14)

`tests/system.db.test.js` runs complete API processes on real ports with a real PostgreSQL. It uses them only through HTTP and
WebSocket, like the website. Redis is the stand-in from `tests/helpers/miniRedis.js`. Nothing here has run on Neon yet.

## Where each scenario is tested

| Scenario | Test |
|---|---|
| The 42-step journey, two matches at once, a viewer who drops out and returns | `system.db` |
| Database unavailable during an over, and an API that starts without a database | `system.db` (local PostgreSQL only: it needs a proxy that cuts the connection) |
| Redis unavailable, publisher or API restart | `system.db`, `realtime.db` |
| Suspended operator, on requests and on the live connection | `system.db`, `realtime.db` |
| Duplicate and simultaneous scoring | `system.db`, `scoring.db` |
| Impossible match steps and corrections | `system.db`, `scoring.db` |
| Other people's matches, tournaments and operators; roles; every private route without a sign-in | `system.db`, `dashboards.db`, `adminOps` |
| Invalid, forged, expired and reused tokens | `auth`, `auth.db`, `security` |
| WebSocket limits and foreign websites | `realtime.db` |
| Hostile and malformed input | `system.db` |
| Rate limits | `auth`, `ai.db` |
| AI failure | `ai`, `ai.db` |

## What happens when something is away

| Away | What people see |
|---|---|
| PostgreSQL | 503 `DATABASE_UNAVAILABLE`, or `DATABASE_OUTCOME_UNKNOWN` if a change may have been saved. Live connections stay open and catch up. An operator sends the same ball again with the same key, which never counts it twice. Nobody is signed out. |
| Redis | Scoring continues. Viewers are kept current from PostgreSQL, about 2 seconds later. |
| The API | The page says it cannot reach the service. Live scores reconnect by themselves. |
| The AI service | Official figures instead of an answer. |

During an outage an answer can take up to 10 seconds, because Prisma waits that long for a connection.

## Performance

Run it on a throwaway local database with `TEST_DATABASE_URL=... npm run test:performance`. It is not part of the normal tests.

Measured on 26 December 2026 on one Windows computer that ran the API, PostgreSQL 18, the Redis stand-in and all the viewers. These are
not figures for the deployed service: Neon, Upstash and the internet add their own delays.

| Measured | Target | Result |
|---|---|---|
| Save a ball, 5 matches at once, 500 viewers (95%) | under 500 ms | 69 ms |
| From pressing save until a viewer has the score (95%, 15,000 deliveries) | under 1,000 ms | 89 ms |
| 500 viewers return and catch up on 10 balls | under 5 s | 0.8 s |
| 200 saved scores published after Redis returns | under 10 s | 1.5 s |
| Eight main pages, 20 requests at a time (95%) | under 500 ms | 14 to 54 ms |

500 viewers is the most that has been tested. The home page makes the most database queries (17).
