import type { MediaStatus, Prisma, PrismaClient } from "@prisma/client";
import { completionPatchForStatus, todayCalendarDate } from "@/lib/completion";
import { prisma } from "@/lib/prisma";
import {
  newSeasonOut,
  rollupSeries,
  seasonAverage,
  seasonCounts,
  seasonsWatchedWithShow,
  type RollupSeason,
  type RollupSeries,
  type RollupUserSeason,
  type SeriesPatch,
} from "@/lib/season-rollup";
import { statusAfterRating } from "@/lib/status-rules";
import { upsertUserMedia } from "@/lib/db/user-media";

type PrismaLike = PrismaClient | Prisma.TransactionClient;

/**
 * Per-user season reads and writes. Every season write runs the rollup
 * (`lib/season-rollup.ts`) in the same transaction, so the show's own
 * `UserMedia` row never disagrees with its seasons.
 */

const SERIES_SELECT = {
  status: true,
  personalRating: true,
  personalRatingManual: true,
  completedAt: true,
  completedAtUnsure: true,
} as const;

const NO_SERIES_ROW: RollupSeries = {
  status: "UNTRACKED",
  personalRating: null,
  personalRatingManual: false,
  completedAt: null,
  completedAtUnsure: false,
};

type ShowState = {
  seasons: RollupSeason[];
  rows: (RollupUserSeason & { completedAtUnsure: boolean })[];
  series: RollupSeries;
  hasSeriesRow: boolean;
};

async function loadShowState(
  client: PrismaLike,
  userId: string,
  mediaId: string,
): Promise<ShowState> {
  const [seasons, rows, series] = await Promise.all([
    client.mediaSeason.findMany({
      where: { mediaId },
      select: { id: true, number: true, airDate: true, episodeCount: true },
      orderBy: { number: "asc" },
    }),
    client.userSeason.findMany({
      where: { userId, season: { mediaId } },
      select: {
        seasonId: true,
        status: true,
        rating: true,
        completedAt: true,
        completedAtUnsure: true,
      },
    }),
    client.userMedia.findUnique({
      where: { userId_mediaId: { userId, mediaId } },
      select: SERIES_SELECT,
    }),
  ]);
  return {
    seasons,
    rows,
    series: series ?? NO_SERIES_ROW,
    hasSeriesRow: series != null,
  };
}

/** Write a rollup patch. A season-derived rating is written as not manual. */
async function writeSeriesPatch(
  client: PrismaLike,
  userId: string,
  mediaId: string,
  patch: SeriesPatch,
) {
  if (Object.keys(patch).length === 0) return;
  await upsertUserMedia(
    userId,
    mediaId,
    "personalRating" in patch
      ? { ...patch, personalRatingManual: false }
      : patch,
    client,
  );
}

/** Re-run the rollup for one user's show and write what changed. */
export async function rollupShowForUser(
  userId: string,
  mediaId: string,
  client: PrismaLike = prisma,
): Promise<SeriesPatch> {
  const state = await loadShowState(client, userId, mediaId);
  const patch = rollupSeries(
    state.seasons,
    state.rows,
    state.series,
    todayCalendarDate(),
  );
  await writeSeriesPatch(client, userId, mediaId, patch);
  return patch;
}

/**
 * The first time someone touches a season of a show they had already marked
 * watched as a whole, record the seasons they watched with it (undated), so
 * one season's change doesn't make the rest look unwatched.
 */
async function recordSeasonsWatchedWithShow(
  tx: PrismaLike,
  userId: string,
  state: ShowState,
) {
  if (state.rows.length > 0) return;
  const watched = seasonsWatchedWithShow(
    state.seasons,
    state.series,
    todayCalendarDate(),
  );
  if (watched.length === 0) return;
  await tx.userSeason.createMany({
    data: watched.map((season) => ({
      userId,
      seasonId: season.id,
      status: "COMPLETED" as MediaStatus,
    })),
    skipDuplicates: true,
  });
  for (const season of watched) {
    state.rows.push({
      seasonId: season.id,
      status: "COMPLETED",
      rating: null,
      completedAt: null,
      completedAtUnsure: false,
    });
  }
}

export type SeasonWriteResult = {
  /** The season's status and rating after the write. */
  status: MediaStatus;
  rating: number | null;
  /** What an Undo should restore the season to. */
  previousStatus: MediaStatus;
  autoCompleted: boolean;
  /** The show's rating after the rollup, and whether it changed. */
  showRating: number | null;
  showRatingChanged: boolean;
};

/**
 * Set one season's status, rating, or both, then roll up the show. Entering
 * COMPLETED stamps today's date, as it does for a title; rating a season you
 * hadn't started marks it completed (`statusAfterRating`).
 */
export async function writeSeason(
  userId: string,
  mediaId: string,
  seasonId: string,
  change: { status?: MediaStatus; rating?: number | null },
): Promise<SeasonWriteResult | null> {
  return prisma.$transaction(async (tx) => {
    const state = await loadShowState(tx, userId, mediaId);
    if (!state.seasons.some((season) => season.id === seasonId)) return null;
    await recordSeasonsWatchedWithShow(tx, userId, state);

    const existing = state.rows.find((row) => row.seasonId === seasonId);
    const previousStatus: MediaStatus = existing?.status ?? "UNTRACKED";
    let status = change.status ?? previousStatus;
    let autoCompleted = false;
    if (change.status === undefined && change.rating != null) {
      const promoted = statusAfterRating(previousStatus);
      if (promoted) {
        status = promoted;
        autoCompleted = true;
      }
    }
    const rating =
      change.rating !== undefined ? change.rating : (existing?.rating ?? null);
    const dates = completionPatchForStatus(
      previousStatus,
      status,
      existing ?? { completedAt: null, completedAtUnsure: false },
    );

    const data = { status, rating, ...dates };
    await tx.userSeason.upsert({
      where: { userId_seasonId: { userId, seasonId } },
      update: data,
      create: { userId, seasonId, ...data },
    });

    const nextRow = {
      seasonId,
      status,
      rating,
      completedAt:
        dates.completedAt !== undefined
          ? dates.completedAt
          : (existing?.completedAt ?? null),
      completedAtUnsure:
        dates.completedAtUnsure ?? existing?.completedAtUnsure ?? false,
    };
    const rows = [
      ...state.rows.filter((row) => row.seasonId !== seasonId),
      nextRow,
    ];
    const patch = rollupSeries(
      state.seasons,
      rows,
      state.series,
      todayCalendarDate(),
    );
    await writeSeriesPatch(tx, userId, mediaId, patch);

    return {
      status,
      rating,
      previousStatus,
      autoCompleted,
      showRating:
        patch.personalRating !== undefined
          ? patch.personalRating
          : state.series.personalRating,
      showRatingChanged: patch.personalRating !== undefined,
    };
  });
}

/**
 * "I've watched seasons 1–N": every aired season up to N that isn't completed
 * becomes completed, undated, so fixing up an old show never re-dates it to
 * today. Then the show rolls up.
 */
export async function markSeasonsWatchedThrough(
  userId: string,
  mediaId: string,
  throughNumber: number,
): Promise<SeriesPatch> {
  return prisma.$transaction(async (tx) => {
    const state = await loadShowState(tx, userId, mediaId);
    await recordSeasonsWatchedWithShow(tx, userId, state);
    const today = todayCalendarDate();
    const byId = new Map(state.rows.map((row) => [row.seasonId, row]));
    const targets = state.seasons.filter(
      (season) =>
        season.number <= throughNumber &&
        seasonCounts(season, byId.get(season.id), today) &&
        byId.get(season.id)?.status !== "COMPLETED",
    );
    // Two statements whatever the count, so "seasons 1–30" can't run the
    // interactive transaction past its timeout over Neon's latency.
    const targetIds = targets.map((season) => season.id);
    await tx.userSeason.updateMany({
      where: { userId, seasonId: { in: targetIds } },
      data: { status: "COMPLETED" },
    });
    await tx.userSeason.createMany({
      data: targetIds.map((seasonId) => ({
        userId,
        seasonId,
        status: "COMPLETED" as MediaStatus,
      })),
      skipDuplicates: true,
    });
    for (const season of targets) {
      const row = byId.get(season.id);
      if (row) row.status = "COMPLETED";
      else
        state.rows.push({
          seasonId: season.id,
          status: "COMPLETED",
          rating: null,
          completedAt: null,
          completedAtUnsure: false,
        });
    }
    const patch = rollupSeries(state.seasons, state.rows, state.series, today);
    await writeSeriesPatch(tx, userId, mediaId, patch);
    return patch;
  });
}

/**
 * What a status set on the whole show does to its seasons, for a user who
 * tracks them. Marking the show watched completes every aired season (undated);
 * un-watching resets every season. Other statuses leave the seasons alone.
 * No rollup runs: the status set on the show is the statement.
 */
export async function applySeriesStatusToSeasons(
  userId: string,
  mediaId: string,
  status: MediaStatus,
) {
  if (status !== "COMPLETED" && status !== "UNTRACKED") return;
  const rows = await prisma.userSeason.findMany({
    where: { userId, season: { mediaId } },
    select: { seasonId: true, status: true },
  });
  if (rows.length === 0) return;

  if (status === "UNTRACKED") {
    await prisma.userSeason.updateMany({
      where: { userId, season: { mediaId } },
      data: {
        status: "UNTRACKED",
        completedAt: null,
        completedAtUnsure: false,
      },
    });
    return;
  }

  const today = todayCalendarDate();
  const byId = new Map(
    rows.map((row) => [
      row.seasonId,
      { ...row, rating: null, completedAt: null },
    ]),
  );
  const seasons = await prisma.mediaSeason.findMany({
    where: { mediaId },
    select: { id: true, number: true, airDate: true, episodeCount: true },
  });
  const targets = seasons.filter(
    (season) =>
      byId.get(season.id)?.status !== "COMPLETED" &&
      seasonCounts(season, byId.get(season.id), today),
  );
  await prisma.$transaction(
    targets.map((season) =>
      prisma.userSeason.upsert({
        where: { userId_seasonId: { userId, seasonId: season.id } },
        update: { status: "COMPLETED" },
        create: { userId, seasonId: season.id, status: "COMPLETED" },
      }),
    ),
  );
}

/** Users with season rows on the given seasons, for re-running their rollups. */
export async function usersTrackingSeasons(
  mediaId: string,
  numbers: number[],
): Promise<string[]> {
  if (numbers.length === 0) return [];
  const rows = await prisma.userSeason.findMany({
    where: { season: { mediaId, number: { in: numbers } } },
    select: { userId: true },
    distinct: ["userId"],
  });
  return rows.map((row) => row.userId);
}

export type UserSeasonView = {
  status: MediaStatus;
  rating: number | null;
  completedAt: string | null;
};

export type SeasonTrackingView = {
  /** Keyed by season id. */
  bySeason: Record<string, UserSeasonView>;
  /** Unrounded, episode-weighted; null when no season is rated. */
  seasonAverage: number | null;
  /** The show's rating was set directly, not taken from the seasons. */
  ratingIsManual: boolean;
  /** Finished, but this later season has aired since (`newSeasonOut`). */
  newSeason: number | null;
};

/** One user's season state for the show's detail page. */
export async function getSeasonTracking(
  userId: string,
  mediaId: string,
): Promise<SeasonTrackingView> {
  const state = await loadShowState(prisma, userId, mediaId);
  const bySeason: Record<string, UserSeasonView> = {};
  for (const row of state.rows) {
    bySeason[row.seasonId] = {
      status: row.status,
      rating: row.rating,
      completedAt: row.completedAt?.toISOString() ?? null,
    };
  }
  return {
    bySeason,
    seasonAverage: seasonAverage(state.seasons, state.rows),
    ratingIsManual: state.series.personalRatingManual,
    newSeason: newSeasonOut(
      state.seasons,
      state.rows,
      state.series,
      todayCalendarDate(),
    ),
  };
}

/** One season as a JSON export carries it (see `buildJsonExport`). */
export type ExportedSeason = {
  number?: number;
  title?: string | null;
  airDate?: string | Date | null;
  episodeCount?: number | null;
  userSeasons?: Array<{
    status?: string;
    rating?: number | null;
    completedAt?: string | Date | null;
    completedAtUnsure?: boolean;
  }>;
};

const MEDIA_STATUSES = new Set<string>([
  "UNTRACKED",
  "WATCHLIST",
  "BACKLOG",
  "IN_PROGRESS",
  "COMPLETED",
  "PAUSED",
  "DROPPED",
  "NOT_INTERESTED",
]);

function exportedDate(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Restore a JSON export's seasons onto a show. A show the import just created
 * gets the exported seasons as its catalog seasons; an existing show keeps its
 * own. The user's season state is attached by season number, and only where
 * they have none yet: an import fills blanks, never overwrites.
 */
export async function importSeasonState(
  userId: string,
  mediaId: string,
  exported: ExportedSeason[],
  isNew: boolean,
) {
  const valid = exported.filter(
    (season): season is ExportedSeason & { number: number } =>
      Number.isInteger(season.number) && (season.number ?? 0) >= 1,
  );
  if (valid.length === 0) return;

  if (isNew) {
    await prisma.mediaSeason.createMany({
      data: valid.map((season) => ({
        mediaId,
        number: season.number,
        title: season.title ?? null,
        airDate: exportedDate(season.airDate),
        episodeCount: season.episodeCount ?? null,
      })),
      skipDuplicates: true,
    });
  }

  const withState = valid.filter((season) => season.userSeasons?.[0]);
  if (withState.length === 0) return;
  const seasons = await prisma.mediaSeason.findMany({
    where: {
      mediaId,
      number: { in: withState.map((season) => season.number) },
    },
    select: { id: true, number: true },
  });
  const idByNumber = new Map(
    seasons.map((season) => [season.number, season.id]),
  );
  const rows = withState.flatMap((season) => {
    const seasonId = idByNumber.get(season.number);
    const state = season.userSeasons![0];
    if (!seasonId) return [];
    const status = MEDIA_STATUSES.has(state.status ?? "")
      ? (state.status as MediaStatus)
      : "UNTRACKED";
    const rating =
      typeof state.rating === "number" &&
      state.rating >= 0 &&
      state.rating <= 10
        ? state.rating
        : null;
    return [
      {
        userId,
        seasonId,
        status,
        rating,
        completedAt:
          status === "COMPLETED" ? exportedDate(state.completedAt) : null,
        completedAtUnsure:
          status === "COMPLETED" ? Boolean(state.completedAtUnsure) : false,
      },
    ];
  });
  // skipDuplicates: a season you already track keeps what you have.
  await prisma.userSeason.createMany({ data: rows, skipDuplicates: true });
}
