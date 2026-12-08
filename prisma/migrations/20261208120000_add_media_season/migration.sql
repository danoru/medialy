-- CreateTable
CREATE TABLE "MediaSeason" (
    "id" TEXT NOT NULL,
    "mediaId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT,
    "airDate" TIMESTAMP(3),
    "episodeCount" INTEGER,
    "posterUrl" TEXT,
    "manuallyEdited" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MediaSeason_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MediaSeason_airDate_idx" ON "MediaSeason"("airDate");

-- CreateIndex
CREATE UNIQUE INDEX "MediaSeason_mediaId_number_key" ON "MediaSeason"("mediaId", "number");

-- AddForeignKey
ALTER TABLE "MediaSeason" ADD CONSTRAINT "MediaSeason_mediaId_fkey" FOREIGN KEY ("mediaId") REFERENCES "MediaItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
