-- CreateTable
CREATE TABLE "user_files" (
    "id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "key" VARCHAR(200) NOT NULL,
    "mime_type" VARCHAR(50) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_files_key_key" ON "user_files"("key");

-- CreateIndex
CREATE INDEX "user_files_owner_id_created_at_idx" ON "user_files"("owner_id", "created_at");

-- AddForeignKey
ALTER TABLE "user_files" ADD CONSTRAINT "user_files_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

