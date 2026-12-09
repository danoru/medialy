-- AlterTable
ALTER TABLE "UserMedia" ADD COLUMN     "personalRatingManual" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "SeasonExternalRating" (
    "id" TEXT NOT NULL,
    "seasonId" TEXT NOT NULL,
    "source" "ExternalRatingSource" NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "scale" DOUBLE PRECISION NOT NULL DEFAULT 100,
    "sourceUrl" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SeasonExternalRating_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UserSeason" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "seasonId" TEXT NOT NULL,
    "status" "MediaStatus" NOT NULL DEFAULT 'UNTRACKED',
    "rating" DOUBLE PRECISION,
    "completedAt" TIMESTAMP(3),
    "completedAtUnsure" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserSeason_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SeasonExternalRating_seasonId_source_key" ON "SeasonExternalRating"("seasonId", "source");

-- CreateIndex
CREATE INDEX "UserSeason_userId_idx" ON "UserSeason"("userId");

-- CreateIndex
CREATE INDEX "UserSeason_seasonId_idx" ON "UserSeason"("seasonId");

-- CreateIndex
CREATE UNIQUE INDEX "UserSeason_userId_seasonId_key" ON "UserSeason"("userId", "seasonId");

-- AddForeignKey
ALTER TABLE "SeasonExternalRating" ADD CONSTRAINT "SeasonExternalRating_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "MediaSeason"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSeason" ADD CONSTRAINT "UserSeason_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UserSeason" ADD CONSTRAINT "UserSeason_seasonId_fkey" FOREIGN KEY ("seasonId") REFERENCES "MediaSeason"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Every rating that exists today was set by hand. Flag them so the season
-- rollup never replaces one. Raw SQL leaves "updatedAt" alone, which the
-- activity feed orders by.
UPDATE "UserMedia" SET "personalRatingManual" = true WHERE "personalRating" IS NOT NULL;
