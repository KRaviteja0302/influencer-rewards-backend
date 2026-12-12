-- CreateEnum
CREATE TYPE "PackageRequestStatus" AS ENUM ('PENDING', 'ACTIVE', 'REJECTED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "BannerPlatform" AS ENUM ('GOOGLE_REVIEW', 'YOUTUBE', 'FACEBOOK', 'INSTAGRAM_REELS', 'GENERAL');

-- CreateTable
CREATE TABLE "packages" (
    "id" UUID NOT NULL,
    "name" VARCHAR(60) NOT NULL,
    "tagline" VARCHAR(140),
    "price_paise" BIGINT NOT NULL,
    "duration_days" INTEGER NOT NULL,
    "features" TEXT[],
    "badge" VARCHAR(24),
    "theme" VARCHAR(20) NOT NULL DEFAULT 'VIOLET',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "packages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "package_requests" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "package_id" UUID,
    "package_name" VARCHAR(60) NOT NULL,
    "price_paise" BIGINT NOT NULL,
    "duration_days" INTEGER NOT NULL,
    "status" "PackageRequestStatus" NOT NULL DEFAULT 'PENDING',
    "rejection_reason" TEXT,
    "reviewed_by_id" UUID,
    "reviewed_at" TIMESTAMP(3),
    "starts_at" TIMESTAMP(3),
    "ends_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "package_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "banners" (
    "id" UUID NOT NULL,
    "platform" "BannerPlatform" NOT NULL,
    "title" VARCHAR(80) NOT NULL,
    "subtitle" VARCHAR(160),
    "image_url" TEXT,
    "link_url" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "banners_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "packages_is_active_sort_order_idx" ON "packages"("is_active", "sort_order");

-- CreateIndex
CREATE INDEX "package_requests_user_id_status_idx" ON "package_requests"("user_id", "status");

-- CreateIndex
CREATE INDEX "package_requests_status_created_at_idx" ON "package_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "banners_is_active_sort_order_idx" ON "banners"("is_active", "sort_order");

-- AddForeignKey
ALTER TABLE "package_requests" ADD CONSTRAINT "package_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "package_requests" ADD CONSTRAINT "package_requests_package_id_fkey" FOREIGN KEY ("package_id") REFERENCES "packages"("id") ON DELETE SET NULL ON UPDATE CASCADE;

