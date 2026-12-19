-- Slot allocation for count-based campaigns + platform fee.
ALTER TABLE "campaigns" ADD COLUMN "platform_fee_paise" BIGINT NOT NULL DEFAULT 0;

CREATE TYPE "ReservationStatus" AS ENUM ('WAITING', 'RESERVED', 'COMPLETED', 'EXPIRED', 'FAILED', 'CANCELLED');

CREATE TABLE "campaign_slots" (
    "campaign_id" UUID NOT NULL,
    "total_slots" INTEGER NOT NULL,
    "completed_slots" INTEGER NOT NULL DEFAULT 0,
    "reserved_slots" INTEGER NOT NULL DEFAULT 0,
    "batch_size" INTEGER NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "campaign_slots_pkey" PRIMARY KEY ("campaign_id"),
    CONSTRAINT "campaign_slots_capacity" CHECK (
      "completed_slots" >= 0 AND "reserved_slots" >= 0 AND "batch_size" > 0
      AND "completed_slots" + "reserved_slots" <= "total_slots"
    )
);

CREATE TABLE "campaign_reservations" (
    "id" UUID NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "campaign_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "status" "ReservationStatus" NOT NULL,
    "slot_no" INTEGER,
    "reserved_at" TIMESTAMP(3),
    "expires_at" TIMESTAMP(3),
    "ended_at" TIMESTAMP(3),
    "submission_id" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "campaign_reservations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "campaign_reservations_submission_id_key" ON "campaign_reservations"("submission_id");
CREATE INDEX "campaign_reservations_campaign_id_status_seq_idx" ON "campaign_reservations"("campaign_id", "status", "seq");
CREATE INDEX "campaign_reservations_status_expires_at_idx" ON "campaign_reservations"("status", "expires_at");
CREATE INDEX "campaign_reservations_user_id_idx" ON "campaign_reservations"("user_id");
-- One open turn per user (no duplicate queue entries).
CREATE UNIQUE INDEX "campaign_reservations_one_open_per_user" ON "campaign_reservations"("campaign_id", "user_id")
  WHERE "status" IN ('WAITING', 'RESERVED', 'COMPLETED');
-- One holder per slot number.
CREATE UNIQUE INDEX "campaign_reservations_one_holder_per_slot" ON "campaign_reservations"("campaign_id", "slot_no")
  WHERE "status" IN ('RESERVED', 'COMPLETED');

ALTER TABLE "campaign_slots" ADD CONSTRAINT "campaign_slots_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "campaign_reservations" ADD CONSTRAINT "campaign_reservations_campaign_id_fkey" FOREIGN KEY ("campaign_id") REFERENCES "campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "campaign_reservations" ADD CONSTRAINT "campaign_reservations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "campaign_reservations" ADD CONSTRAINT "campaign_reservations_submission_id_fkey" FOREIGN KEY ("submission_id") REFERENCES "activity_submissions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Count-based campaigns that already exist: proof already sent takes its slot.
INSERT INTO "campaign_slots" ("campaign_id", "total_slots", "batch_size", "updated_at")
SELECT "id", "target_count", LEAST("target_count", CASE WHEN "target_task" = 'YOUTUBE_LONG' THEN 20 ELSE 50 END), CURRENT_TIMESTAMP
FROM "campaigns" WHERE "target_task" IS NOT NULL AND "target_count" > 0;

INSERT INTO "campaign_reservations" ("id", "campaign_id", "user_id", "status", "slot_no", "reserved_at", "ended_at", "submission_id", "created_at", "updated_at")
SELECT gen_random_uuid(), x."campaign_id", x."user_id",
       (CASE WHEN x."status" = 'APPROVED' THEN 'COMPLETED' ELSE 'RESERVED' END)::"ReservationStatus",
       x.rn, x."created_at", CASE WHEN x."status" = 'APPROVED' THEN x."reviewed_at" END, x."id", x."created_at", CURRENT_TIMESTAMP
FROM (
  SELECT d.*, ROW_NUMBER() OVER (PARTITION BY d."campaign_id" ORDER BY (d."status" = 'APPROVED') DESC, d."created_at") AS rn
  FROM (
    SELECT DISTINCT ON (s."campaign_id", s."user_id") s.*
    FROM "activity_submissions" s JOIN "campaign_slots" cs ON cs."campaign_id" = s."campaign_id"
    WHERE s."status" IN ('PENDING', 'APPROVED')
    ORDER BY s."campaign_id", s."user_id", (s."status" = 'APPROVED') DESC, s."created_at"
  ) d
) x JOIN "campaign_slots" cs ON cs."campaign_id" = x."campaign_id"
WHERE x.rn <= cs."total_slots";

UPDATE "campaign_slots" cs SET
  "completed_slots" = (SELECT count(*) FROM "campaign_reservations" r WHERE r."campaign_id" = cs."campaign_id" AND r."status" = 'COMPLETED'),
  "reserved_slots" = (SELECT count(*) FROM "campaign_reservations" r WHERE r."campaign_id" = cs."campaign_id" AND r."status" = 'RESERVED');
