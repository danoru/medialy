import type { MediaStatus } from "@prisma/client";

/**
 * How a show's per-user seasons roll up into its single `UserMedia` row.
 *
 * The series row stays the source of truth: every reader of `status`,
 * `personalRating` and `completedAt` keeps working unchanged. Seasons are an
 * input that writes those fields through this module. Pure, so every rule is
 * unit-tested (`lib/season-rollup.test.ts`); `lib/db/season-tracking.ts` does
 * the reads and writes. The rules are written up in docs/tv-seasons-plan.md.
 */

export type RollupSeason = {
  id: string;
  number: number;
  airDate: Date | null;
  episodeCount: number | null;
};

export type RollupUserSeason = {
  seasonId: string;
  status: MediaStatus;
  rating: number | null;
  completedAt: Date | null;
};

export type RollupSeries = {
  status: MediaStatus;
  personalRating: number | null;
  personalRatingManual: boolean;
  completedAt: Date | null;
  completedAtUnsure: boolean;
};

export type SeriesPatch = Partial<
  Pick<
    RollupSeries,
    "status" | "personalRating" | "completedAt" | "completedAtUnsure"
  >
>;

/** Series statuses the user set on purpose that season progress never overrides. */
const SERIES_OVERRIDES: readonly MediaStatus[] = [
  "DROPPED",
  "PAUSED",
  "NOT_INTERESTED",
];

/** Season statuses that mean "not started". */
const NOT_STARTED: readonly MediaStatus[] = [
  "UNTRACKED",
  "WATCHLIST",
  "BACKLOG",
];

export function seasonStarted(status: MediaStatus) {
  return !NOT_STARTED.includes(status);
}

/**
 * Aired by `today`, or already started by this user. A season with no date
 * that you've watched has evidently aired; one nobody has started and nobody
 * has dated is an announcement, and doesn't count toward being caught up.
 */
export function seasonCounts(
  season: RollupSeason,
  row: RollupUserSeason | undefined,
  today: Date,
) {
  if (row && seasonStarted(row.status)) return true;
  return season.airDate != null && season.airDate.getTime() <= today.getTime();
}

/**
 * Episode-weighted mean of the rated seasons (weight 1 when the count is
 * unknown), on the stored 0–10 scale and unrounded. `null` when nothing is
 * rated. The detail page shows this beside a rating you set on the show.
 */
export function seasonAverage(
  seasons: RollupSeason[],
  rows: RollupUserSeason[],
): number | null {
  const byId = new Map(seasons.map((season) => [season.id, season]));
  let total = 0;
  let weights = 0;
  for (const row of rows) {
    if (row.rating == null) continue;
    const season = byId.get(row.seasonId);
    if (!season) continue;
    const weight =
      season.episodeCount && season.episodeCount > 0 ? season.episodeCount : 1;
    total += row.rating * weight;
    weights += weight;
  }
  return weights === 0 ? null : total / weights;
}

/** Nearest half star: stars are 0–5 in halves, stored doubled, so whole numbers. */
export function roundToHalfStar(rating: number) {
  return Math.min(10, Math.max(0, Math.round(rating)));
}

/**
 * The `UserMedia` fields to write after a season change. Only changed fields
 * are returned; an empty patch means "don't write", which matters because the
 * activity feed orders by `UserMedia.updatedAt`.
 *
 * Status, for the seasons that count (see `seasonCounts`):
 * - all completed → COMPLETED;
 * - any season in progress → IN_PROGRESS (you're watching a new one);
 * - otherwise a COMPLETED show stays COMPLETED: rating season 1 of a show
 *   you finished must not demote it because season 4 is untouched;
 * - otherwise any started season → IN_PROGRESS.
 * DROPPED / PAUSED / NOT_INTERESTED on the show always win.
 *
 * Completion date: when the show is COMPLETED it takes the latest dated
 * season completion, but only if that's later than what it has. A demotion
 * keeps the date (the day you were last caught up); only a series-level
 * un-watch clears it, and that doesn't come through here.
 *
 * Rating: a rating set on the show (`personalRatingManual`) is never touched.
 * Otherwise the show's rating is the episode-weighted season average, rounded
 * to the nearest half star, and cleared again when no season is rated.
 */
export function rollupSeries(
  seasons: RollupSeason[],
  rows: RollupUserSeason[],
  series: RollupSeries,
  today: Date,
): SeriesPatch {
  if (rows.length === 0) return {};
  const patch: SeriesPatch = {};
  const rowBySeason = new Map(rows.map((row) => [row.seasonId, row]));

  const counted = seasons
    .filter((season) => seasonCounts(season, rowBySeason.get(season.id), today))
    .map((season) => rowBySeason.get(season.id));
  const allCompleted =
    counted.length > 0 && counted.every((row) => row?.status === "COMPLETED");
  const anyInProgress = rows.some((row) => row.status === "IN_PROGRESS");
  const anyStarted = rows.some((row) => seasonStarted(row.status));

  let status = series.status;
  if (!SERIES_OVERRIDES.includes(series.status)) {
    if (allCompleted) status = "COMPLETED";
    else if (anyInProgress) status = "IN_PROGRESS";
    else if (series.status !== "COMPLETED" && anyStarted)
      status = "IN_PROGRESS";
  }
  if (status !== series.status) patch.status = status;

  if (status === "COMPLETED") {
    const latest = rows.reduce<Date | null>((best, row) => {
      if (row.status !== "COMPLETED" || !row.completedAt) return best;
      return !best || row.completedAt > best ? row.completedAt : best;
    }, null);
    if (
      latest &&
      (!series.completedAt || latest.getTime() > series.completedAt.getTime())
    ) {
      patch.completedAt = latest;
      if (series.completedAtUnsure) patch.completedAtUnsure = false;
    }
  }

  if (!series.personalRatingManual) {
    const average = seasonAverage(seasons, rows);
    const next = average == null ? null : roundToHalfStar(average);
    if (next !== series.personalRating) patch.personalRating = next;
  }

  return patch;
}

/**
 * Seasons to record as watched the first time someone touches the seasons of
 * a show they had already marked COMPLETED as a whole. Without this, rating
 * season 1 of a finished show would leave seasons 2–4 looking unwatched, and
 * finishing a new season later would never bring the show back to COMPLETED.
 *
 * When the show has a completion date, only seasons that had aired by then
 * count: a season that came out afterwards may well be unwatched. Undated
 * shows take every aired season. The rows are written undated.
 */
export function seasonsWatchedWithShow(
  seasons: RollupSeason[],
  series: Pick<RollupSeries, "status" | "completedAt">,
  today: Date,
): RollupSeason[] {
  if (series.status !== "COMPLETED") return [];
  const cutoff = series.completedAt ?? today;
  return seasons.filter(
    (season) =>
      season.airDate != null && season.airDate.getTime() <= cutoff.getTime(),
  );
}

/**
 * "Caught up · Season N out": a show you finished that has since had a new
 * season air. Computed when a page is read, never stored, so a season
 * airing doesn't rewrite your status or show up as activity.
 *
 * With season rows, you're behind when the latest aired season isn't one
 * you've completed. Without them, only a dated completion can tell: a season
 * that aired after the day you finished is new. An undated show with no
 * season rows can't be judged, so it's left alone rather than guessed at.
 *
 * Returns the latest aired season's number, or null when you're caught up.
 */
export function newSeasonOut(
  seasons: Pick<RollupSeason, "id" | "number" | "airDate">[],
  rows: Pick<RollupUserSeason, "seasonId" | "status">[],
  series: Pick<RollupSeries, "status" | "completedAt">,
  today: Date,
): number | null {
  if (series.status !== "COMPLETED") return null;
  const latest = seasons
    .filter(
      (season) =>
        season.airDate != null && season.airDate.getTime() <= today.getTime(),
    )
    .reduce<
      (typeof seasons)[number] | null
    >((best, season) => (!best || season.number > best.number ? season : best), null);
  if (!latest || latest.number < 2) return null;

  if (rows.length > 0) {
    const row = rows.find((entry) => entry.seasonId === latest.id);
    return row?.status === "COMPLETED" ? null : latest.number;
  }
  if (!series.completedAt) return null;
  return latest.airDate!.getTime() > series.completedAt.getTime()
    ? latest.number
    : null;
}

/**
 * How close a season's change must be to its show's for the show's activity
 * to be "Finished season N". A season write rolls up into the show in the same
 * transaction, so the two timestamps land within moments of each other.
 */
const SAME_WRITE_MS = 60_000;

/**
 * The season whose completion is the show's latest change, if it was one:
 * the activity row then reads "Finished season 3 of …" instead of "Finished …".
 * Several finished in the same write name the highest.
 */
export function finishedSeasonFor(
  showUpdatedAt: Date,
  completedSeasons: Array<{
    number: number;
    updatedAt: Date;
    completedAt: Date | null;
  }>,
): number | null {
  const showDay = Date.UTC(
    showUpdatedAt.getUTCFullYear(),
    showUpdatedAt.getUTCMonth(),
    showUpdatedAt.getUTCDate(),
  );
  let best: number | null = null;
  for (const season of completedSeasons) {
    if (
      Math.abs(season.updatedAt.getTime() - showUpdatedAt.getTime()) >
      SAME_WRITE_MS
    ) {
      continue;
    }
    // Finished that day, not merely touched: rows recorded with the show, bulk
    // marks (both undated) and re-rating an old season don't count.
    // A day either way: completion dates are the user's local calendar day,
    // stored at UTC midnight, and an evening in the Americas is already
    // tomorrow in UTC.
    if (
      !season.completedAt ||
      Math.abs(season.completedAt.getTime() - showDay) > 86_400_000
    ) {
      continue;
    }
    if (best == null || season.number > best) best = season.number;
  }
  return best;
}
