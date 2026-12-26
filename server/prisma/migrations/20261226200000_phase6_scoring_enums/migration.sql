-- Phase 6, part 1: enum values. PostgreSQL cannot use a new enum value in the transaction that adds it,
-- so the columns and checks that depend on these values are in the next migration.
ALTER TYPE "DismissalType" ADD VALUE 'HIT_BALL_TWICE';
ALTER TYPE "DismissalType" ADD VALUE 'OBSTRUCTING_FIELD';
ALTER TYPE "DismissalType" ADD VALUE 'TIMED_OUT';
ALTER TYPE "DismissalType" ADD VALUE 'RETIRED_OUT';
ALTER TYPE "DismissalType" ADD VALUE 'RETIRED_NOT_OUT';

CREATE TYPE "DeliveryKind" AS ENUM ('BALL', 'NON_BALL');
CREATE TYPE "CorrectionType" AS ENUM ('REPLACEMENT', 'REVERSAL');
CREATE TYPE "InningsEndReason" AS ENUM ('ALL_OUT', 'OVERS_COMPLETE', 'TARGET_REACHED', 'NO_BATTER_AVAILABLE', 'MATCH_ENDED');
