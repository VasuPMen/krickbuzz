-- Atomic refresh-token rotation (Phase 3 review).
--
-- One call performs three steps inside a single PL/pgSQL function, which runs as one SQL statement:
--   1. Claim the old token: UPDATE ... WHERE revokedAt IS NULL. Row locking means exactly one
--      concurrent caller matches. Losers wait on the row lock, then re-check and see 0 rows.
--   2. Insert exactly one successor token.
--   3. Link the old token to the successor (replacedById).
-- Any error in steps 2 or 3 aborts the function, and PostgreSQL rolls back step 1 with it. A
-- failed rotation therefore cannot leave a revoked token without a valid successor.
--
-- Timestamps are passed as ISO-8601 UTC text and cast to TIMESTAMP(3), matching how Prisma stores
-- DateTime values (UTC wall-clock in timestamp(3) columns).
--
-- Returns 1 when this call rotated the token, 0 when it lost the race or the token was not live.

CREATE OR REPLACE FUNCTION krikbuzz_rotate_refresh_token(
  p_old_id TEXT,
  p_new_id TEXT,
  p_user_id TEXT,
  p_family_id TEXT,
  p_token_hash TEXT,
  p_expires_at TEXT,
  p_now TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
AS $fn$
DECLARE
  v_now TIMESTAMP(3) := p_now::TIMESTAMP(3);
  v_claimed INTEGER;
BEGIN
  UPDATE "RefreshToken"
     SET "revokedAt" = v_now
   WHERE "id" = p_old_id
     AND "revokedAt" IS NULL;
  GET DIAGNOSTICS v_claimed = ROW_COUNT;

  IF v_claimed <> 1 THEN
    RETURN 0;
  END IF;

  INSERT INTO "RefreshToken" ("id", "userId", "familyId", "tokenHash", "expiresAt", "createdAt")
  VALUES (p_new_id, p_user_id, p_family_id, p_token_hash, p_expires_at::TIMESTAMP(3), v_now);

  UPDATE "RefreshToken"
     SET "replacedById" = p_new_id
   WHERE "id" = p_old_id;

  RETURN 1;
END
$fn$;
