# Krikbuzz Live - notifications and personal features (Phase 13)

```
scoring transaction -> OutboxEvent (PostgreSQL) -> notifier in each API process -> Notification rows
```

- **Nothing is lost.** The event is saved in the same transaction as the score. It is marked (`notifiedAt`) only after its notifications were saved.
- **Nothing is sent twice.** A crash or a second server can repeat the work; the unique key `(userId, dedupeKey)` drops the copies.
- **Redis is not needed.** The notifier wakes after each saved score and sweeps every 15 seconds for 10 minutes after the last activity.
- **One failing match does not hold up the others.** It is tried again with growing pauses.
- **Old news is dropped.** If the server was down, news about play older than one hour is not sent. Results always are.

## Who is told what

A person follows a match through a team in it, a player in either playing XI, or its tournament.

| News | Setting | Default |
|---|---|---|
| The match starts | `matchStart` | on |
| The match ends, with the result | `matchResult` | on |
| A followed player reaches 50 or 100 runs, or takes a fifth wicket in an innings | `favoritePlayer` | on |
| Innings break, or any player reaching one of those marks | `liveRelevant` | off |

`favoriteTeam` and `favoritePlayer` also decide whether following a team or a player counts at all. Followed tournaments always count.
A person who follows a match in several ways is told once. An ordinary ball never notifies anyone. Only active accounts with the User role are told.

A score correction does not send or withdraw a notification. If a milestone is taken away and reached again, it is not announced twice.

## Private data

Favorites, notifications, preferences, match history and AI conversations are always looked up by the signed-in person's id. Someone
else's record is never returned or changed.

- **Favorites:** following something twice is refused with 409 `ALREADY_FOLLOWING`.
- **Match history** (`WatchedMatch`): the matches a User opened while signed in, with the last time. The person can remove one or all.

| Path | Who |
|---|---|
| `GET /api/me/notifications`, `POST /api/me/notifications/:id/read`, `POST /api/me/notifications/read-all` | any signed-in role |
| `GET, PATCH /api/me/profile` | any signed-in role |
| `GET, POST /api/user/favorites`, `DELETE /api/user/favorites/:id` | User |
| `GET, PUT /api/user/preferences` | User |
| `GET, POST, DELETE /api/user/history`, `DELETE /api/user/history/:matchId` | User |
| `GET /api/ai/conversations`, `GET, DELETE /api/ai/conversations/:id` | any signed-in role |
