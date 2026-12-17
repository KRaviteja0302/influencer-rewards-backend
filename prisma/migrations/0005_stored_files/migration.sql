-- Uploaded images kept in the database, so they survive server restarts on hosts
-- whose disk is wiped (e.g. Render free plan). Used when S3 is not configured.
CREATE TABLE "stored_files" (
    "key" VARCHAR(200) NOT NULL,
    "mime_type" VARCHAR(50) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "data" BYTEA NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stored_files_pkey" PRIMARY KEY ("key")
);
