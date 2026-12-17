-- Money an influencer adds to their wallet (paid by UPI / bank transfer, checked by an admin).
ALTER TYPE "WalletTxnSource" ADD VALUE IF NOT EXISTS 'TOPUP';

CREATE TYPE "TopupStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

CREATE TABLE "wallet_topups" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "amount_paise" BIGINT NOT NULL,
    "utr" VARCHAR(40) NOT NULL,
    "screenshot_url" TEXT,
    "status" "TopupStatus" NOT NULL DEFAULT 'PENDING',
    "rejection_reason" TEXT,
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "wallet_topups_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "wallet_topups_amount_positive" CHECK ("amount_paise" > 0)
);
CREATE INDEX "wallet_topups_user_id_created_at_idx" ON "wallet_topups"("user_id", "created_at");
CREATE INDEX "wallet_topups_status_created_at_idx" ON "wallet_topups"("status", "created_at");
CREATE INDEX "wallet_topups_utr_idx" ON "wallet_topups"("utr");
ALTER TABLE "wallet_topups" ADD CONSTRAINT "wallet_topups_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Price taken from the influencer's wallet for the campaign (0 = nothing charged now, e.g. refunded).
ALTER TABLE "campaigns" ADD COLUMN "fee_paise" BIGINT NOT NULL DEFAULT 0;
