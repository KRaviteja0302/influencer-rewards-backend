-- Count-based campaigns: the task the influencer chose (e.g. INSTAGRAM_LIKE) and how many people.
ALTER TABLE "campaigns" ADD COLUMN "target_task" VARCHAR(30);
ALTER TABLE "campaigns" ADD COLUMN "target_count" INTEGER;
