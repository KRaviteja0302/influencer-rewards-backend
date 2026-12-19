-- Influencers start at once, without waiting for an admin. PENDING is not used any more.
-- REJECTED stays: it now means blocked by an admin.
ALTER TABLE "influencers" ALTER COLUMN "verification_status" SET DEFAULT 'VERIFIED';
UPDATE "influencers" SET "verification_status" = 'VERIFIED', "verified_at" = now() WHERE "verification_status" = 'PENDING';
UPDATE "system_configs" SET "value" = replace("value"::text, 'enter your Instagram handle and profile link. Our team verifies the account; once verified you can create campaigns with a budget and reward activities from the web dashboard.', 'enter your name and tap Submit. Your dashboard opens at once, and you can add your first campaign.')::jsonb WHERE "key" = 'support.faq';
