-- How many campaigns may be live at one time. NULL = unlimited.
ALTER TABLE "packages" ADD COLUMN "max_live_campaigns" INTEGER DEFAULT 1;
ALTER TABLE "package_requests" ADD COLUMN "max_live_campaigns" INTEGER DEFAULT 1;

-- Existing packages only had the limit as text ("5 live campaigns", "Unlimited campaigns").
UPDATE "packages" p SET "max_live_campaigns" = LEAST(GREATEST(x.n, 1), 1000)
FROM (
  SELECT pk."id", substring(f from '^\s*(\d{1,6})\s+(?:live\s+)?campaigns?\s*$')::int AS n
  FROM "packages" pk, unnest(pk."features") AS f
  WHERE f ~* '^\s*\d{1,6}\s+(live\s+)?campaigns?\s*$'
) x
WHERE x."id" = p."id" AND x.n IS NOT NULL;

UPDATE "packages" SET "max_live_campaigns" = NULL
WHERE EXISTS (SELECT 1 FROM unnest("features") AS f WHERE f ~* '^\s*unlimited\s+(live\s+)?campaigns?\s*$');

-- The app now gets this line from the number, so the typed copy is removed.
UPDATE "packages" SET "features" = ARRAY(
  SELECT f FROM unnest("features") WITH ORDINALITY AS t(f, i)
  WHERE f !~* '^\s*(\d{1,6}|unlimited)\s+(live\s+)?campaigns?\s*$'
  ORDER BY i
);

UPDATE "package_requests" r SET "max_live_campaigns" = p."max_live_campaigns"
FROM "packages" p WHERE p."id" = r."package_id";

-- New rows always state the limit, so NULL is never written by accident.
ALTER TABLE "packages" ALTER COLUMN "max_live_campaigns" DROP DEFAULT;
ALTER TABLE "package_requests" ALTER COLUMN "max_live_campaigns" DROP DEFAULT;
