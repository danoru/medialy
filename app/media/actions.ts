"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import {
  type CreditRole,
  MediaStatus,
  type MediaType,
  Prisma,
} from "@prisma/client";
import { creditKindForRole } from "@/lib/credits";
import {
  searchCatalogPeople,
  type ContributorSuggestion,
} from "@/lib/db/people";
import {
  clearComparisonsForMedia,
  findExistingMediaItem,
  mediaMutationDataWithUniqueTitle,
  replaceManualExternalRatings,
  replaceMediaConnections,
  upsertMediaRelations,
  userMediaMutationData,
} from "@/lib/media";
import {
  getMergePreview,
  mergeMediaItems,
  type MergePreview,
} from "@/lib/media-merge";
import { prisma } from "@/lib/prisma";
import { recomputeMediaScores } from "@/lib/scoring/recompute";
import { queueToast } from "@/lib/toast";
import {
  mediaFormInputFromFormData,
  parseOptionalRating,
} from "@/lib/validation";
import { DEFAULT_USER_MEDIA, upsertUserMedia } from "@/lib/db/user-media";
import { completionFromForm, completionPatchForStatus } from "@/lib/completion";
import { requireUser, requireUserId } from "@/lib/user";
import { inputToSnapshot, snapshotMediaItem } from "@/lib/edit-suggestions";
import { statusAfterRating } from "@/lib/status-rules";
import {
  applySeriesStatusToSeasons,
  rollupShowForUser,
} from "@/lib/db/season-tracking";

export type MediaFormActionState = {
  message: string;
  severity: "error" | "success";
  submittedAt: number;
};

const duplicateMediaState = (): MediaFormActionState => ({
  message: "Media item already exists.",
  severity: "error",
  submittedAt: Date.now(),
});

export async function createMediaItem(
  _state: MediaFormActionState,
  formData: FormData,
) {
  try {
    const user = await requireUser();
    const input = mediaFormInputFromFormData(formData);

    if (!user.isAdmin) {
      await prisma.mediaEditSuggestion.create({
        data: {
          mediaId: null,
          userId: user.id,
          beforeJson: null,
          afterJson: JSON.stringify(inputToSnapshot(input)),
        },
      });
      revalidatePath("/admin/edits");
      revalidatePath("/admin");
      await queueToast("Thanks! Your addition was sent for admin review.");
      redirect("/library");
    }

    const media = await prisma.$transaction(async (tx) => {
      const existing = await findExistingMediaItem(tx, input);
      if (existing) return null;

      const data = await mediaMutationDataWithUniqueTitle(tx, input);
      const created = await tx.mediaItem.create({
        data: { ...data, createdById: user.id },
      });
      await tx.userMedia.create({
        data: {
          userId: user.id,
          mediaId: created.id,
          ...userMediaMutationData(input),
        },
      });
      return created;
    });

    if (!media) return duplicateMediaState();

    await upsertMediaRelations(media.id, input);
    await replaceMediaConnections(media.id, input);
    await replaceManualExternalRatings(media.id, input);
    await recomputeMediaScores(media.id, user.id);
    revalidatePath("/library");
    revalidatePath("/upcoming");
    await queueToast(`${media.title} added.`);
    redirect(`/media/${media.id}`);
  } catch (error) {
    if (isUniqueMediaTitleError(error)) return duplicateMediaState();
    throw error;
  }
}

export async function updateMediaItem(
  id: string,
  _state: MediaFormActionState,
  formData: FormData,
) {
  try {
    const user = await requireUser();
    const input = mediaFormInputFromFormData(formData);

    if (!user.isAdmin) {
      const before = await snapshotMediaItem(id);
      await prisma.mediaEditSuggestion.create({
        data: {
          mediaId: id,
          userId: user.id,
          beforeJson: before ? JSON.stringify(before) : null,
          afterJson: JSON.stringify(inputToSnapshot(input)),
        },
      });
      revalidatePath("/admin/edits");
      revalidatePath("/admin");
      await queueToast("Thanks! Your edit was sent for admin review.");
      redirect(`/media/${id}`);
    }

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await findExistingMediaItem(tx, input, id);
      if (existing) return false;

      const data = await mediaMutationDataWithUniqueTitle(tx, input, id);
      await tx.mediaItem.update({
        where: { id },
        data,
      });
      // The metadata form carries no per-user fields any more, so this is
      // usually empty — don't create a stray UserMedia row for nothing.
      const userData = userMediaMutationData(input);
      if (Object.keys(userData).length > 0) {
        await upsertUserMedia(user.id, id, userData, tx);
      }
      return true;
    });

    if (!updated) return duplicateMediaState();

    await upsertMediaRelations(id, input);
    await replaceMediaConnections(id, input);
    await replaceManualExternalRatings(id, input);
    await recomputeMediaScores(id, user.id);
    revalidatePath("/library");
    revalidatePath("/upcoming");
    revalidatePath(`/media/${id}`);
    await queueToast("Media item saved.");
    redirect(`/media/${id}`);
  } catch (error) {
    if (isUniqueMediaTitleError(error)) return duplicateMediaState();
    throw error;
  }
}

/** Pages whose content depends on the viewer's ratings/statuses. */
function revalidateUserMediaViews(id?: string) {
  revalidatePath("/");
  revalidatePath("/dashboard");
  revalidatePath("/library");
  revalidatePath("/watchlist");
  revalidatePath("/discover");
  if (id) revalidatePath(`/media/${id}`);
}

/**
 * Wider sweep for deletes and merges: an item disappearing can empty a
 * collection, orphan a comparison queue, or clear the review queue, none of
 * which `revalidateUserMediaViews` covers.
 */
function revalidateAfterCatalogChange(survivorId?: string) {
  revalidateUserMediaViews(survivorId);
  revalidatePath("/upcoming");
  revalidatePath("/compare");
  revalidatePath("/discover/collections");
  revalidatePath("/admin/edits");
  revalidatePath("/admin");
}

export type RateResult = {
  personalRating: number | null;
  /** Status the item is on now. */
  status: MediaStatus;
  /** Status it was on before — what an Undo should restore. */
  previousStatus: MediaStatus;
  /** True when this rating promoted the item to COMPLETED. */
  autoCompleted: boolean;
  /** True when clearing the show's own rating fell back to its season average. */
  fromSeasons?: boolean;
};

/**
 * Rate an item. Rating something you hadn't started implies you finished it, so
 * we promote the status (see `statusAfterRating`) rather than nagging with a
 * follow-up prompt. Returns what happened so the client can surface it — and
 * offer an Undo — instead of silently changing state behind the user's back.
 */
export async function updateMediaRating(
  id: string,
  formData: FormData,
): Promise<RateResult> {
  const personalRating = parseOptionalRating(formData.get("personalRating"));
  const userId = await requireUserId();

  const existing = await prisma.userMedia.findUnique({
    where: { userId_mediaId: { userId, mediaId: id } },
    select: { status: true, completedAt: true, completedAtUnsure: true },
  });
  const previousStatus: MediaStatus = existing?.status ?? "UNTRACKED";

  // Clearing a rating is not a statement that you watched it — only promote on
  // an actual score.
  const promoted =
    personalRating == null ? null : statusAfterRating(previousStatus);

  // The client rolls back and shows an error toast when this throws, so a stale
  // id surfaces there rather than as the generic error page.
  const saved = await guardMissingMedia(() =>
    upsertUserMedia(userId, id, {
      personalRating,
      ...(promoted
        ? {
            status: promoted,
            ...completionPatchForStatus(
              previousStatus,
              promoted,
              existing ?? DEFAULT_USER_MEDIA,
            ),
          }
        : {}),
    }),
  );
  if (!saved) throw new Error("That media item no longer exists.");
  // A rating that marked the show watched marks its seasons too, as the
  // Watched button does.
  if (promoted) await applySeriesStatusToSeasons(userId, id, promoted);
  // Clearing the show's own rating hands it back to its season average.
  const rolledUp =
    personalRating == null ? await rollupShowForUser(userId, id) : {};
  await recomputeMediaScores(id, userId);
  revalidateUserMediaViews(id);

  return {
    personalRating:
      rolledUp.personalRating !== undefined
        ? rolledUp.personalRating
        : personalRating,
    status: promoted ?? previousStatus,
    previousStatus,
    autoCompleted: promoted != null,
    fromSeasons: rolledUp.personalRating != null,
  };
}

export async function updateMediaStatus(id: string, formData: FormData) {
  const status = String(formData.get("status") ?? "");
  if (!isMediaStatus(status)) {
    await queueToast("Invalid status.", "error");
    return;
  }

  const userId = await requireUserId();
  if (!(await writeStatus(userId, id, status))) return;
  revalidateUserMediaViews(id);
}

/** Direct status write used by Undo and by the Watched toggle. */
export async function setMediaStatus(id: string, status: MediaStatus) {
  if (!isMediaStatus(status)) return;
  const userId = await requireUserId();
  if (!(await writeStatus(userId, id, status))) return;
  revalidateUserMediaViews(id);
}

/**
 * The Letterboxd-style Watched toggle. Un-watching returns the item to
 * UNTRACKED — we don't try to reconstruct whatever it was before, because that
 * history isn't stored and guessing would be worse than a predictable reset.
 */
export async function setMediaWatched(id: string, watched: boolean) {
  const userId = await requireUserId();
  if (!(await writeStatus(userId, id, watched ? "COMPLETED" : "UNTRACKED"))) {
    return;
  }
  revalidateUserMediaViews(id);
}

/**
 * Every status write goes through here so the completion date follows the
 * status: becoming COMPLETED stamps today, leaving it clears the date.
 */
async function writeStatus(
  userId: string,
  mediaId: string,
  status: MediaStatus,
): Promise<boolean> {
  const existing = await prisma.userMedia.findUnique({
    where: { userId_mediaId: { userId, mediaId } },
    select: { status: true, completedAt: true, completedAtUnsure: true },
  });
  const saved = await guardMissingMedia(() =>
    upsertUserMedia(userId, mediaId, {
      status,
      ...completionPatchForStatus(
        existing?.status ?? "UNTRACKED",
        status,
        existing ?? DEFAULT_USER_MEDIA,
      ),
    }),
  );
  // Watched / un-watched on a show whose seasons you track carries down to
  // them; see `applySeriesStatusToSeasons`.
  if (saved) await applySeriesStatusToSeasons(userId, mediaId, status);
  return saved;
}

/**
 * The "Completed on" control: a calendar date (`completedAt`, "YYYY-MM-DD"),
 * or "not sure" (`unsure` checked), or blank to leave the title undated.
 */
export async function setMediaCompletedAt(id: string, formData: FormData) {
  const resolved = completionFromForm({
    completedAt: formData.get("completedAt"),
    unsure: formData.get("unsure") != null,
  });
  if ("error" in resolved) {
    await queueToast(resolved.error, "error");
    return;
  }
  const userId = await requireUserId();
  const existing = await prisma.userMedia.findUnique({
    where: { userId_mediaId: { userId, mediaId: id } },
    select: { status: true },
  });
  if (existing?.status !== "COMPLETED") {
    await queueToast("Mark it as finished first.", "error");
    return;
  }
  if (!(await guardMissingMedia(() => upsertUserMedia(userId, id, resolved)))) {
    return;
  }
  revalidateUserMediaViews(id);
}

export async function toggleFavoriteMediaItem(id: string) {
  const userId = await requireUserId();
  const item = await prisma.userMedia.findUnique({
    where: { userId_mediaId: { userId, mediaId: id } },
    select: { isFavorite: true },
  });
  const isFavorite = !(item?.isFavorite ?? false);
  if (
    !(await guardMissingMedia(() =>
      upsertUserMedia(userId, id, { isFavorite }),
    ))
  ) {
    return;
  }
  revalidatePath("/library");
  revalidatePath(`/media/${id}`);
  await queueToast(isFavorite ? "Added to favorites." : "Removed favorite.");
}

export async function archiveMediaItem(id: string) {
  const userId = await requireUserId();
  if (
    !(await guardMissingMedia(() =>
      upsertUserMedia(userId, id, { isArchived: true }),
    ))
  ) {
    return;
  }
  revalidatePath("/library");
  await queueToast("Media item archived.");
  redirect("/library");
}

export async function unarchiveMediaItem(id: string) {
  const userId = await requireUserId();
  if (
    !(await guardMissingMedia(() =>
      upsertUserMedia(userId, id, { isArchived: false }),
    ))
  ) {
    return;
  }
  revalidatePath("/library");
  await queueToast("Media item unarchived.");
  redirect(`/media/${id}`);
}

/**
 * Hard-delete a catalog item and everything hanging off it — used to clear out
 * duplicates, so it has to take every user's data with it, not just the
 * admin's. Most relations cascade at the DB level (UserMedia, genres, tags,
 * credits, external ratings, list items, notes, relations in both directions,
 * release events, edit suggestions). `PairwiseComparison` is the exception:
 * its FKs are ON DELETE RESTRICT, so the delete fails with a FK violation for
 * any item that has ever been compared unless we clear those rows first.
 *
 * See `clearComparisonsForMedia` for why the comparison partners need fixing
 * up rather than just having their rows deleted.
 */
export async function deleteMediaItem(id: string) {
  const user = await requireUser();
  if (!user.isAdmin) {
    await queueToast("Only admins can delete shared catalog items.", "error");
    redirect(`/media/${id}`);
  }

  const item = await prisma.mediaItem.findUnique({
    where: { id },
    select: { title: true },
  });
  if (!item) {
    await queueToast("That media item no longer exists.", "error");
    redirect("/library");
  }

  const partners = await prisma.$transaction(async (tx) => {
    const affected = await clearComparisonsForMedia(tx, id);
    await tx.mediaItem.delete({ where: { id } });
    return affected;
  });

  // Sequential rather than Promise.all — this fans out over every partner item
  // and we'd rather not open that many connections at once.
  for (const { userId, mediaId } of partners) {
    await recomputeMediaScores(mediaId, userId);
  }

  revalidateAfterCatalogChange();
  await queueToast(`Deleted "${item.title}" and everything linked to it.`);
  redirect("/library");
}

/** Dry run behind the merge confirmation step. Admin-only: the counts describe
 *  other people's libraries. */
export async function previewMediaMerge(
  duplicateId: string,
  survivorId: string,
): Promise<MergePreview | null> {
  const user = await requireUser();
  if (!user.isAdmin) return null;
  return getMergePreview(duplicateId, survivorId);
}

/**
 * Fold a duplicate entry into the one it duplicates, then delete it. See
 * `lib/media-merge.ts` for how each colliding table is resolved.
 */
export async function mergeMediaItem(duplicateId: string, formData: FormData) {
  const user = await requireUser();
  if (!user.isAdmin) {
    await queueToast("Only admins can merge shared catalog items.", "error");
    redirect(`/media/${duplicateId}`);
  }

  const survivorId = String(formData.get("survivorId") ?? "").trim();
  if (!survivorId) {
    await queueToast("Pick an item to merge into first.", "error");
    redirect(`/media/${duplicateId}/edit`);
  }

  const { result, partners } = await mergeMediaItems(duplicateId, survivorId);
  if (!result.ok) {
    await queueToast(MERGE_FAILURE_MESSAGE[result.reason], "error");
    redirect(`/media/${duplicateId}/edit`);
  }

  // Statuses and ratings moved, so every user holding the survivor needs their
  // personal score redone — plus the partners whose comparisons went away.
  const survivorUsers = await prisma.userMedia.findMany({
    where: { mediaId: survivorId },
    select: { userId: true },
  });
  for (const { userId } of survivorUsers) {
    await recomputeMediaScores(survivorId, userId);
  }
  for (const { userId, mediaId } of partners) {
    await recomputeMediaScores(mediaId, userId);
  }

  revalidateAfterCatalogChange(survivorId);
  await queueToast(
    `Merged "${result.duplicateTitle}" into "${result.survivorTitle}".`,
  );
  redirect(`/media/${survivorId}`);
}

const MERGE_FAILURE_MESSAGE = {
  missing: "One of those items no longer exists.",
  "same-item": "An item can't be merged into itself.",
  "type-mismatch":
    "Those are different media types. Link them as related titles instead.",
} as const;

const MAX_NOTE_LENGTH = 5000;

export async function addNote(id: string, formData: FormData) {
  const userId = await requireUserId();
  const body = String(formData.get("body") ?? "")
    .trim()
    .slice(0, MAX_NOTE_LENGTH);
  if (body) {
    const saved = await guardMissingMedia(() =>
      prisma.note.create({ data: { userId, mediaId: id, body } }),
    );
    if (!saved) return;
  }
  revalidatePath(`/media/${id}`);
}

export async function updateNote(
  noteId: string,
  mediaId: string,
  formData: FormData,
) {
  const userId = await requireUserId();
  const body = String(formData.get("body") ?? "")
    .trim()
    .slice(0, MAX_NOTE_LENGTH);
  if (body) {
    await prisma.note.updateMany({
      where: { id: noteId, userId },
      data: { body },
    });
  } else {
    await prisma.note.deleteMany({ where: { id: noteId, userId } });
  }
  revalidatePath(`/media/${mediaId}`);
}

function isUniqueMediaTitleError(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002" &&
    Array.isArray(error.meta?.target) &&
    error.meta.target.includes("title") &&
    error.meta.target.includes("mediaType")
  );
}

/**
 * Run a per-user write against a media id that may have been deleted (or never
 * existed). A missing row surfaces as a foreign-key (P2003) or not-found
 * (P2025) error; turn that into a toast and `false` instead of the generic
 * error page. Wrap only the Prisma write — never a `redirect()`, which works
 * by throwing.
 */
async function guardMissingMedia(
  write: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    if (isMissingRecordError(error)) {
      await queueToast("That media item no longer exists.", "error");
      return false;
    }
    throw error;
  }
}

function isMissingRecordError(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2003" || error.code === "P2025")
  );
}

function isMediaStatus(value: string): value is MediaStatus {
  return Object.values(MediaStatus).includes(value as MediaStatus);
}

/** Title search backing the relation-target picker on the edit page. */
export async function searchMediaItemsForRelation(
  excludeId: string,
  query: string,
): Promise<{ id: string; title: string; mediaType: MediaType }[]> {
  await requireUserId();
  const q = query.trim();
  if (q.length < 2) return [];
  return prisma.mediaItem.findMany({
    where: {
      id: { not: excludeId },
      title: { contains: q, mode: "insensitive" },
    },
    select: { id: true, title: true, mediaType: true },
    orderBy: { title: "asc" },
    take: 10,
  });
}

/**
 * Name suggestions for a credit field ("Directed by", "Developed by"…), from
 * the cached catalog. The role decides whether people or companies are offered.
 */
export async function searchCreditNames(
  role: CreditRole,
  query: string,
): Promise<ContributorSuggestion[]> {
  await requireUserId();
  return searchCatalogPeople(query, creditKindForRole(role));
}
