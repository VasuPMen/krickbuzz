# Krikbuzz Live - live updates (Phase 8)

```
scoring transaction -> MatchEvent + OutboxEvent (PostgreSQL)
                         -> publisher -> Redis Stream -> every API process -> WebSocket viewers
viewers that fall behind <- MatchEvent (PostgreSQL)
```

- **Saved together.** A score change and its event are one transaction. A refused or rolled-back change has no event.
- **Numbered per match.** `sequence` is the match version: it starts at 1 and rises by one per change. There is no order between matches.
- **At least once.** An event is marked published only after Redis accepted it, so a crash can publish it twice. Viewers never see
  that: each connection only accepts the next sequence, drops older ones, and fills gaps from PostgreSQL.
- **One publisher at a time**, chosen by a database lock, however many API processes run.
- **Checked on Upstash** on 26 December 2026 with two publishers and two readers: in order, about 0.2 seconds from save to viewer.
- **Redis is not the record.** While it is down or not configured, watched matches are checked in PostgreSQL every 2 seconds, and
  unpublished events wait in the outbox. With Redis up, that check runs every 15 seconds as a safety net.
- **Notifications** use the same saved events, but come straight from PostgreSQL. See `notifications.md`.
- **An idle server does not poll**, so the database can go to sleep. It polls only while a match is watched or was scored in the last 10 minutes.

## Event (version 1)

`{ eventId, matchId, inningsId, type, sequence, timestamp, version, payload }`

Types: `INNINGS_STARTED`, `DELIVERY_RECORDED`, `SCORE_CORRECTED`, `INNINGS_COMPLETED`, `MATCH_ENDED`. `payload.state` is the whole public
score after the change: `{ status, innings: [...], result }`. A delivery also has `payload.delivery` with its label and commentary.

## WebSocket: `/api/live`

| Client sends | Server answers |
|---|---|
| `{ type: "guest" }`, first, for visitors without an account | `authenticated` |
| `{ type: "auth", token }`, first and within 5 seconds | `authenticated`, or closes with 4401 |
| `{ type: "subscribe", matchId, lastSequence? }` | Missed events in order, then `subscribed` with the current `sequence` and `state`, then live `event` messages |
| `{ type: "unsubscribe", matchId }` | `unsubscribed` |

After more than 200 missed events, only the current state is sent.

- **Who may watch:** guests any match, read-only, as on the public site. Signed in: Users and Super Admin any match, an Admin its own matches, a Scoring Operator its assigned matches.
- **Close 4401** means: refresh the session and reconnect. The session is checked again every 30 seconds.
- **Limits:** only the configured `FRONTEND_URL` origin, 4 KB per message, 40 messages in 10 seconds, 20 matches per connection. A viewer
  that cannot keep up is disconnected and catches up when it returns.
