-- Platform fee inside the price + refund for missing likes. Older campaigns keep 0 = no refund.
ALTER TABLE "campaigns" ADD COLUMN "missing_refund_paise" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "refunded_paise" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "settled_at" TIMESTAMP(3);
