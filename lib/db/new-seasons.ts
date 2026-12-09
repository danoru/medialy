import { todayCalendarDate } from "@/lib/completion";
import { prisma } from "@/lib/prisma";
import { newSeasonOut } from "@/lib/season-rollup";

/**
 * Shows the user finished that have had a new season air since: media id →
 * the latest aired season's number and premiere date. See `newSeasonOut` for the rule.
 *
 * Reads only the user's own COMPLETED, unarchived shows and their aired
 * seasons, never the cached catalog scan. Pass `mediaIds` to check just the
 * titles on screen.
 */
export type NewSeason = { number: number; airDate: Date };

export async function getNewSeasonsForUser(
  userId: string,
  mediaIds?: string[],
): Promise<Map<string, NewSeason>> {
  if (mediaIds && mediaIds.length === 0) return new Map();
  const today = todayCalendarDate();
  const shows = await prisma.userMedia.findMany({
    where: {
      userId,
      status: "COMPLETED",
      isArchived: false,
      media: {
        mediaType: "TV_SHOW",
        // Season 1 is the show's own release; a second season must have aired.
        seasons: { some: { number: { gte: 2 }, airDate: { lte: today } } },
      },
      ...(mediaIds ? { mediaId: { in: mediaIds } } : {}),
    },
    select: {
      mediaId: true,
      status: true,
      completedAt: true,
      media: {
        select: {
          seasons: {
            where: { airDate: { lte: today } },
            select: {
              id: true,
              number: true,
              airDate: true,
              userSeasons: { where: { userId }, select: { status: true } },
            },
          },
        },
      },
    },
  });

  const result = new Map<string, NewSeason>();
  for (const show of shows) {
    const seasons = show.media.seasons;
    const rows = seasons.flatMap((season) =>
      season.userSeasons.map((row) => ({
        seasonId: season.id,
        status: row.status,
      })),
    );
    // Any season row at all (even on an unaired season) means the user
    // tracks this show's seasons; the aired ones are all we loaded, which is
    // all `newSeasonOut` looks at.
    const number = newSeasonOut(seasons, rows, show, today);
    const season = seasons.find((entry) => entry.number === number);
    if (number != null && season?.airDate) {
      result.set(show.mediaId, { number, airDate: season.airDate });
    }
  }
  return result;
}
