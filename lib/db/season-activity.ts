import { prisma } from "@/lib/prisma";
import { finishedSeasonFor } from "@/lib/season-rollup";

/**
 * For activity rows (one per user per title), which ones were finishing a
 * season: `${userId}:${mediaId}` → season number. See `finishedSeasonFor`.
 * Reads only those users' completed season rows on those shows.
 */
export async function getFinishedSeasons(
  rows: Array<{ userId: string; mediaId: string; updatedAt: Date }>,
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  if (rows.length === 0) return result;
  const seasons = await prisma.userSeason.findMany({
    where: {
      status: "COMPLETED",
      userId: { in: [...new Set(rows.map((row) => row.userId))] },
      season: { mediaId: { in: [...new Set(rows.map((row) => row.mediaId))] } },
    },
    select: {
      userId: true,
      updatedAt: true,
      completedAt: true,
      season: { select: { mediaId: true, number: true } },
    },
  });
  const byShow = new Map<
    string,
    Array<{ number: number; updatedAt: Date; completedAt: Date | null }>
  >();
  for (const row of seasons) {
    const key = `${row.userId}:${row.season.mediaId}`;
    const list = byShow.get(key) ?? [];
    list.push({
      number: row.season.number,
      updatedAt: row.updatedAt,
      completedAt: row.completedAt,
    });
    byShow.set(key, list);
  }
  for (const row of rows) {
    const key = `${row.userId}:${row.mediaId}`;
    const number = finishedSeasonFor(row.updatedAt, byShow.get(key) ?? []);
    if (number != null) result.set(key, number);
  }
  return result;
}
