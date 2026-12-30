-- App login with mobile number + 4-digit PIN (no SMS cost). OTP stays for later.
ALTER TABLE "users" ADD COLUMN "pin_hash" TEXT,
ADD COLUMN "pin_failed_attempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN "pin_locked_until" TIMESTAMP(3),
ADD COLUMN "pin_changed_at" TIMESTAMP(3),
ADD COLUMN "device_id_hash" VARCHAR(64);

-- "Forgot PIN" from a phone the account was not used on: an admin checks it first.
CREATE TYPE "PinResetStatus" AS ENUM ('PENDING', 'ALLOWED', 'REJECTED');

CREATE TABLE "pin_reset_requests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "device_id_hash" VARCHAR(64) NOT NULL,
    "status" "PinResetStatus" NOT NULL DEFAULT 'PENDING',
    "handled_by_id" UUID,
    "handled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "pin_reset_requests_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "pin_reset_requests_status_created_at_idx" ON "pin_reset_requests"("status", "created_at");
CREATE INDEX "pin_reset_requests_user_id_status_idx" ON "pin_reset_requests"("user_id", "status");
ALTER TABLE "pin_reset_requests" ADD CONSTRAINT "pin_reset_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
