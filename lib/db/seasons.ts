import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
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
  await applySeasonPlan(
    mediaId,
    planFormSeasonChanges(stored, changes ?? [], removals ?? []),
  );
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
    },
    orderBy: { number: "asc" },
  });
  return rows.map((row) => ({
    ...row,
    airDate: row.airDate?.toISOString() ?? null,
  }));
}
