"use server";

import { revalidatePath } from "next/cache";
import { MediaStatus } from "@prisma/client";
import {
  markSeasonsWatchedThrough,
  writeSeason,
  type SeasonWriteResult,
} from "@/lib/db/season-tracking";
import { recomputeMediaScores } from "@/lib/scoring/recompute";
import { requireUserId } from "@/lib/user";
import { parseOptionalRating } from "@/lib/validation";

/**
 * Per-season tracking on a show's detail page. Each write rolls up into the
 * show's own status, rating and date (`lib/season-rollup.ts`).
 */

function revalidateShow(mediaId: string) {
  revalidatePath("/");
  revalidatePath("/dashboard");
  revalidatePath("/library");
  revalidatePath("/watchlist");
  revalidatePath(`/media/${mediaId}`);
}

async function afterWrite(
  mediaId: string,
  userId: string,
  result: SeasonWriteResult,
) {
  if (result.showRatingChanged) await recomputeMediaScores(mediaId, userId);
  revalidateShow(mediaId);
  return result;
}

/** Rate a season. Rating one you hadn't started marks it watched. */
export async function rateSeason(
  mediaId: string,
  seasonId: string,
  formData: FormData,
): Promise<SeasonWriteResult> {
  const rating = parseOptionalRating(formData.get("personalRating"));
  const userId = await requireUserId();
  const result = await writeSeason(userId, mediaId, seasonId, { rating });
  if (!result) throw new Error("That season no longer exists.");
  return afterWrite(mediaId, userId, result);
}

/** Set a season's status; also what an Undo after a rating calls. */
export async function setSeasonStatus(
  mediaId: string,
  seasonId: string,
  status: MediaStatus,
): Promise<SeasonWriteResult | null> {
  if (!Object.values(MediaStatus).includes(status)) return null;
  const userId = await requireUserId();
  const result = await writeSeason(userId, mediaId, seasonId, { status });
  if (!result) return null;
  return afterWrite(mediaId, userId, result);
}

/** "I've watched seasons 1–N", undated. */
export async function markSeasonsWatched(
  mediaId: string,
  throughNumber: number,
) {
  if (!Number.isInteger(throughNumber) || throughNumber < 1) return;
  const userId = await requireUserId();
  const patch = await markSeasonsWatchedThrough(userId, mediaId, throughNumber);
  if (patch.personalRating !== undefined) {
    await recomputeMediaScores(mediaId, userId);
  }
  revalidateShow(mediaId);
}
