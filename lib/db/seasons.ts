import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { rollupShowForUser } from "@/lib/db/season-tracking";
import { recomputeMediaScores } from "@/lib/scoring/recompute";
import {
  DERIVED_FROM_SEASONS_JSON,
  deriveSeriesCriticScore,
  planDerivedSeriesScores,
  SEASON_CRITIC_SOURCES,
  type SeasonCriticScores,
  planFormSeasonChanges,
  planIsEmpty,
  type SeasonInput,
  type SeasonPlan,
  type StoredSeason,
} from "@/lib/seasons";

type PrismaLike = PrismaClient | Prisma.TransactionClient;

const STORED_SEASON_SELECT = {
  id: true,
  number: true,
  title: true,
  airDate: true,
  episodeCount: true,
  posterUrl: true,
  manuallyEdited: true,
} as const;

export function loadStoredSeasons(
  mediaId: string,
  client: PrismaLike = prisma,
): Promise<StoredSeason[]> {
  return client.mediaSeason.findMany({
    where: { mediaId },
    select: STORED_SEASON_SELECT,
    orderBy: { number: "asc" },
  });
}

/** Write a reconcile plan (see `lib/seasons.ts`) in one transaction. */
export async function applySeasonPlan(mediaId: string, plan: SeasonPlan) {
  if (planIsEmpty(plan)) return;
  await prisma.$transaction(async (tx) => {
    if (plan.delete.length > 0) {
      await tx.mediaSeason.deleteMany({
        where: { mediaId, id: { in: plan.delete.map((entry) => entry.id) } },
      });
    }
    for (const entry of plan.update) {
      await tx.mediaSeason.update({
        where: { id: entry.id },
        data: entry.data,
      });
    }
    if (plan.create.length > 0) {
      await tx.mediaSeason.createMany({
        data: plan.create.map((entry) => ({ mediaId, ...entry })),
        skipDuplicates: true,
      });
    }
  });
}

/** The edit form's season changes → stored rows. Nothing submitted, nothing done. */
export async function applyFormSeasonChanges(
  mediaId: string,
  changes: SeasonInput[] | undefined,
  removals: number[] | undefined,
) {
  if (!changes?.length && !removals?.length) return;
  const stored = await loadStoredSeasons(mediaId);
  const plan = planFormSeasonChanges(stored, changes ?? [], removals ?? []);
  if (planIsEmpty(plan)) {
    await writeSeasonCriticScores(mediaId, changes ?? []);
    return;
  }
  // Read before writing: removing a season cascades its user rows away, and
  // their owners' shows still need rolling up afterwards.
  const users = await prisma.userSeason.findMany({
    where: { season: { mediaId } },
    select: { userId: true },
    distinct: ["userId"],
  });
  await applySeasonPlan(mediaId, plan);
  await writeSeasonCriticScores(mediaId, changes ?? []);
  // A new date, a new season or a removed one can change where each user's
  // show stands.
  for (const { userId } of users) {
    const patch = await rollupShowForUser(userId, mediaId);
    // Their personal score follows their rating; the editor's own is
    // recomputed by the save, but nobody else's would be.
    if (patch.personalRating !== undefined) {
      await recomputeMediaScores(mediaId, userId);
    }
  }
}

/**
 * The critic scores the form sent for each changed season (see
 * `SeasonInput.criticScores`). The show's derived score is refreshed later,
 * by `refreshDerivedSeriesScores`, once its own manual scores are written.
 */
async function writeSeasonCriticScores(
  mediaId: string,
  changes: SeasonInput[],
) {
  const withScores = changes.filter((change) => change.criticScores);
  if (withScores.length === 0) return;
  const seasons = await prisma.mediaSeason.findMany({
    where: {
      mediaId,
      number: { in: withScores.map((change) => change.number) },
    },
    select: { id: true, number: true },
  });
  const idByNumber = new Map(
    seasons.map((season) => [season.number, season.id]),
  );
  for (const change of withScores) {
    const seasonId = idByNumber.get(change.number);
    if (!seasonId) continue;
    for (const source of SEASON_CRITIC_SOURCES) {
      if (!(source in change.criticScores!)) continue;
      const score = change.criticScores![source];
      if (score == null) {
        await prisma.seasonExternalRating.deleteMany({
          where: { seasonId, source },
        });
      } else {
        await prisma.seasonExternalRating.upsert({
          where: { seasonId_source: { seasonId, source } },
          create: { seasonId, source, score, scale: 100 },
          update: { score },
        });
      }
    }
  }
}

/**
 * Bring a show's derived critic scores in line with its seasons. A score
 * entered on the show itself always wins and is never touched; see
 * `planDerivedSeriesScores`. Returns whether anything changed, so the caller
 * knows to recompute the consensus score.
 */
export async function refreshDerivedSeriesScores(
  mediaId: string,
): Promise<boolean> {
  const [seasons, existing] = await Promise.all([
    prisma.mediaSeason.findMany({
      where: { mediaId },
      select: {
        episodeCount: true,
        externalRatings: { select: { source: true, score: true } },
      },
    }),
    prisma.externalRating.findMany({
      where: { mediaId, source: { in: [...SEASON_CRITIC_SOURCES] } },
      select: { source: true, score: true, metadataJson: true },
    }),
  ]);
  const derived = Object.fromEntries(
    SEASON_CRITIC_SOURCES.map((source) => [
      source,
      deriveSeriesCriticScore(
        seasons.map((season) => ({
          episodeCount: season.episodeCount,
          score:
            season.externalRatings.find((row) => row.source === source)
              ?.score ?? null,
        })),
      ),
    ]),
  );
  const writes = planDerivedSeriesScores(existing, derived);
  for (const write of writes) {
    if (write.action === "delete") {
      await prisma.externalRating.deleteMany({
        where: { mediaId, source: write.source },
      });
    } else {
      await prisma.externalRating.upsert({
        where: { mediaId_source: { mediaId, source: write.source } },
        create: {
          mediaId,
          source: write.source,
          score: write.score,
          scale: 100,
          metadataJson: DERIVED_FROM_SEASONS_JSON,
        },
        update: { score: write.score, fetchedAt: new Date() },
      });
    }
  }
  return writes.length > 0;
}

/** Seasons for a newly created show, straight from the provider. */
export async function createProviderSeasons(
  mediaId: string,
  seasons: SeasonInput[] | undefined,
) {
  if (!seasons || seasons.length === 0) return;
  await prisma.mediaSeason.createMany({
    data: seasons.map((season) => ({
      mediaId,
      number: season.number,
      title: season.title,
      airDate: season.airDate ? new Date(season.airDate) : null,
      episodeCount: season.episodeCount,
      posterUrl: season.posterUrl ?? null,
    })),
    skipDuplicates: true,
  });
}

/** A season as the detail and edit pages show it. */
export type SeasonView = {
  id: string;
  number: number;
  title: string | null;
  airDate: string | null; // ISO
  episodeCount: number | null;
  /** How many people track this season; the edit form warns before removing. */
  trackedBy?: number;
  /** Critic scores for this season, by source. */
  criticScores?: SeasonCriticScores;
};

export async function getSeasonViews(mediaId: string): Promise<SeasonView[]> {
  const rows = await prisma.mediaSeason.findMany({
    where: { mediaId },
    select: {
      id: true,
      number: true,
      title: true,
      airDate: true,
      episodeCount: true,
      _count: { select: { userSeasons: true } },
      externalRatings: { select: { source: true, score: true } },
    },
    orderBy: { number: "asc" },
  });
  return rows.map(({ _count, externalRatings, ...row }) => ({
    ...row,
    airDate: row.airDate?.toISOString() ?? null,
    trackedBy: _count.userSeasons,
    criticScores: Object.fromEntries(
      externalRatings.map((rating) => [rating.source, rating.score]),
    ) as SeasonCriticScores,
  }));
}
