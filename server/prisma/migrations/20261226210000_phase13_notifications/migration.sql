-- Phase 13: match notifications and match history. Additive only.

ALTER TABLE "OutboxEvent" ADD COLUMN "notifiedAt" TIMESTAMP(3);
-- Events from before this feature must not notify anyone now.
UPDATE "OutboxEvent" SET "notifiedAt" = CURRENT_TIMESTAMP;
CREATE INDEX "OutboxEvent_notifiedAt_matchId_sequence_idx" ON "OutboxEvent"("notifiedAt", "matchId", "sequence");

ALTER TABLE "Notification" ADD COLUMN "matchId" TEXT;
ALTER TABLE "Notification" ADD CONSTRAINT "Notification_matchId_fkey"
  FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Finding the followers of a match starts from the target, not from the person.
CREATE INDEX "Favorite_teamId_idx" ON "Favorite"("teamId");
CREATE INDEX "Favorite_playerId_idx" ON "Favorite"("playerId");
CREATE INDEX "Favorite_tournamentId_idx" ON "Favorite"("tournamentId");

CREATE TABLE "WatchedMatch" (
    "userId" TEXT NOT NULL,
    "matchId" TEXT NOT NULL,
    "watchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WatchedMatch_pkey" PRIMARY KEY ("userId","matchId")
);
CREATE INDEX "WatchedMatch_userId_watchedAt_idx" ON "WatchedMatch"("userId", "watchedAt");
ALTER TABLE "WatchedMatch" ADD CONSTRAINT "WatchedMatch_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WatchedMatch" ADD CONSTRAINT "WatchedMatch_matchId_fkey"
  FOREIGN KEY ("matchId") REFERENCES "Match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
