-- Phase 6, part 2: what the scoring engine needs to rebuild a score from its history.
-- Additive only. Existing rows keep their meaning through the defaults.

ALTER TABLE "Innings" ADD COLUMN "endReason" "InningsEndReason";

ALTER TABLE "Delivery"
  ADD COLUMN "kind" "DeliveryKind" NOT NULL DEFAULT 'BALL',
  ADD COLUMN "noBallRunsType" "ExtraType",
  ADD COLUMN "isBoundary" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "crossings" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "bowlerReplaced" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "penaltyToBowling" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "correctionType" "CorrectionType";

ALTER TABLE "BatterInningsStats" ADD COLUMN "battingOrder" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "Scorecard"
  ADD COLUMN "byes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "legByes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "wides" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "noBalls" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "penalties" INTEGER NOT NULL DEFAULT 0;

-- Partnerships are ordered by their own number: a batter who retires not out ends a partnership without a wicket.
ALTER TABLE "Partnership" ADD COLUMN "ordinal" INTEGER;
UPDATE "Partnership" SET "ordinal" = "wicketNumber";
ALTER TABLE "Partnership" ALTER COLUMN "ordinal" SET NOT NULL;
DROP INDEX "Partnership_inningsId_wicketNumber_key";
CREATE UNIQUE INDEX "Partnership_inningsId_ordinal_key" ON "Partnership"("inningsId", "ordinal");

-- A row is corrected at most once, so every correction chain has exactly one newest row.
CREATE UNIQUE INDEX "Delivery_correctsDeliveryId_key" ON "Delivery"("correctsDeliveryId");

ALTER TABLE "Delivery" ADD CONSTRAINT "delivery_crossings_nonnegative" CHECK ("crossings" >= 0);
ALTER TABLE "Delivery" ADD CONSTRAINT "delivery_correction_type"
  CHECK (("correctsDeliveryId" IS NULL) = ("correctionType" IS NULL));
ALTER TABLE "Delivery" ADD CONSTRAINT "delivery_non_ball"
  CHECK ("kind" = 'BALL' OR (NOT "isLegal" AND "batterRuns" = 0 AND "crossings" = 0 AND "extraType" IN ('NONE', 'PENALTY')));
ALTER TABLE "Delivery" ADD CONSTRAINT "delivery_penalty_non_ball"
  CHECK (("extraType" <> 'PENALTY' OR "kind" = 'NON_BALL') AND (NOT "penaltyToBowling" OR "extraType" = 'PENALTY'));
ALTER TABLE "Delivery" ADD CONSTRAINT "delivery_no_ball_runs_type"
  CHECK (("noBallRunsType" IS NOT NULL) = ("extraType" = 'NO_BALL' AND "extraRuns" > 1)
    AND ("noBallRunsType" IS NULL OR "noBallRunsType" IN ('BYE', 'LEG_BYE')));

-- Correction records are part of the official history, so they are append-only like the deliveries.
CREATE TRIGGER "scoring_correction_append_only"
  BEFORE UPDATE OR DELETE ON "ScoringCorrection"
  FOR EACH ROW EXECUTE FUNCTION krikbuzz_forbid_mutation();
