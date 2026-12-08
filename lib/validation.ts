import { parseSeasonRemovals, parseStagedSeasons } from "@/lib/seasons";
import {
  MediaStatus,
  MediaType,
  RelationKind,
  ReleaseKind,
} from "@prisma/client";
import {
  CREDIT_ROLES_BY_MEDIA_TYPE,
  creditKindForRole,
  splitCreditNames,
  type CreditInput,
} from "@/lib/credits";
import type {
  CsvMediaRow,
  MediaFormInput,
  MediaRelationInput,
  MediaReleaseEventInput,
} from "@/lib/types";
import {
  parseManualExternalRatings,
  parseManualExternalRatingRemovals,
} from "@/lib/external-ratings";
import { normalizeSearchText } from "@/lib/text-normalization";
import {
  MAX_GENRES_PER_ITEM,
  normalizeGenreName,
  normalizeGenresForMediaType,
  normalizeCanonicalTagsForMediaType,
  normalizeTagKey,
  normalizeTagName,
  splitGenresAndTags,
} from "@/lib/taxonomy";

const mediaTypes = new Set<string>(Object.values(MediaType));
const mediaStatuses = new Set<string>(Object.values(MediaStatus));

export function normalizeName(value: string) {
  return value.trim().replace(/\s+/g, " ");
}

/**
 * Accept only absolute http(s) URLs. Empty input passes through as "" so the
 * field stays optional; anything else (javascript:, data:, mailto:, relative
 * paths, garbage) is rejected so it can't reach an `<a href>` or fetcher.
 */
export function sanitizeExternalUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("External URL must use http or https.");
    }
    return url.toString();
  } catch {
    throw new Error("External URL must be a valid http(s) URL.");
  }
}

export function normalizeKey(title: string, mediaType: string) {
  return `${normalizeSearchText(normalizeName(title))}::${mediaType.toUpperCase()}`;
}

export function coerceMediaType(
  value: FormDataEntryValue | string | null,
): MediaType {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase()
    .replaceAll(" ", "_");
  if (!mediaTypes.has(normalized)) {
    throw new Error(`Invalid media type: ${String(value ?? "")}`);
  }
  return normalized as MediaType;
}

export function coerceMediaStatus(
  value: FormDataEntryValue | string | null,
): MediaStatus {
  const normalized = String(value ?? "")
    .trim()
    .toUpperCase()
    .replaceAll(" ", "_");
  if (!mediaStatuses.has(normalized)) {
    throw new Error(`Invalid status: ${String(value ?? "")}`);
  }
  return normalized as MediaStatus;
}

export function parseOptionalDate(value: FormDataEntryValue | string | null) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date: ${raw}`);
  }
  return parsed;
}

export function parseOptionalNumber(value: FormDataEntryValue | string | null) {
  const raw = String(value ?? "").trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid number: ${raw}`);
  }
  return parsed;
}

export function splitNames(value: FormDataEntryValue | string | null) {
  return String(value ?? "")
    .split(/[;,]/)
    .map(normalizeName)
    .filter(Boolean);
}

export function mediaFormInputFromFormData(formData: FormData): MediaFormInput {
  const title = normalizeName(String(formData.get("title") ?? ""));
  if (!title) {
    throw new Error("Title is required.");
  }
  const mediaType = coerceMediaType(formData.get("mediaType"));

  const metadataJson = String(formData.get("metadataJson") ?? "").trim();
  if (metadataJson) {
    JSON.parse(metadataJson);
  }

  // No `status` / `personalRating` / `isFavorite` here: the metadata form is
  // shared-catalog data only. Those are per-user fields and are written by the
  // rating controls straight to `UserMedia` — routing them through this form
  // meant a non-admin's score was dropped on the way to admin review.
  return {
    title,
    originalTitle: normalizeName(String(formData.get("originalTitle") ?? "")),
    mediaType,
    description: String(formData.get("description") ?? "").trim(),
    releaseDate: parseOptionalDate(formData.get("releaseDate")),
    externalUrl: sanitizeExternalUrl(String(formData.get("externalUrl") ?? "")),
    metadataJson,
    genres: parseCanonicalGenres(formData.getAll("genres"), mediaType),
    tags: parseSelectedTags(formData.get("tags")),
    credits: parseCreditsFromFormData(formData, mediaType),
    externalRatings: parseManualExternalRatings(formData, mediaType),
    externalRatingRemovals: parseManualExternalRatingRemovals(
      formData,
      mediaType,
    ),
    relations: parseStagedRelations(formData.get("relationsJson")),
    releaseEvents: parseStagedReleaseEvents(formData.get("releaseEventsJson")),
    ...(mediaType === "TV_SHOW"
      ? {
          seasonChanges: parseStagedSeasons(formData.get("seasonsJson")),
          seasonRemovals: parseSeasonRemovals(
            formData.get("seasonRemovalsJson"),
          ),
        }
      : {}),
  };
}

/**
 * Relations and re-releases are staged client-side by `MediaConnectionsPanel`
 * and submitted as one JSON blob each, so they save with the rest of the form.
 *
 * Returns `undefined` when the field is absent — that means the submitter isn't
 * managing connections at all, which must not be confused with "remove them".
 */
function parseStagedRelations(
  raw: FormDataEntryValue | null,
): MediaRelationInput[] | undefined {
  const parsed = parseJsonArray(raw);
  if (!parsed) return undefined;
  const relations: MediaRelationInput[] = [];
  for (const entry of parsed) {
    const record = entry as Record<string, unknown>;
    const kind = record.kind;
    const otherId = record.otherId;
    if (!isRelationKind(kind) || typeof otherId !== "string" || !otherId) {
      continue;
    }
    relations.push({
      kind,
      direction: record.direction === "inverse" ? "inverse" : "forward",
      otherId,
      otherTitle:
        typeof record.otherTitle === "string" ? record.otherTitle : otherId,
    });
  }
  return relations;
}

function parseStagedReleaseEvents(
  raw: FormDataEntryValue | null,
): MediaReleaseEventInput[] | undefined {
  const parsed = parseJsonArray(raw);
  if (!parsed) return undefined;
  const events: MediaReleaseEventInput[] = [];
  for (const entry of parsed) {
    const record = entry as Record<string, unknown>;
    const kind = record.kind;
    if (!isReleaseKind(kind) || typeof record.date !== "string") continue;
    const date = new Date(record.date);
    if (Number.isNaN(date.getTime())) continue;
    events.push({
      kind,
      date: date.toISOString(),
      title:
        typeof record.title === "string" && record.title.trim()
          ? record.title.trim()
          : null,
    });
  }
  return events;
}

function parseJsonArray(raw: FormDataEntryValue | null): unknown[] | undefined {
  if (raw == null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isRelationKind(value: unknown): value is RelationKind {
  return (
    typeof value === "string" &&
    (Object.values(RelationKind) as string[]).includes(value)
  );
}

function isReleaseKind(value: unknown): value is ReleaseKind {
  return (
    typeof value === "string" &&
    (Object.values(ReleaseKind) as string[]).includes(value)
  );
}

export function mediaFormInputFromCsvRow(row: CsvMediaRow): MediaFormInput {
  const title = normalizeName(row.title ?? "");
  if (!title) throw new Error("Title is required.");
  const mediaType = coerceMediaType(row.mediaType);
  const split = splitGenresAndTags(mediaType, splitNames(row.genres ?? ""));

  return {
    title,
    originalTitle: normalizeName(row.originalTitle ?? ""),
    mediaType,
    status: row.status ? coerceMediaStatus(row.status) : "UNTRACKED",
    description: row.description?.trim() ?? "",
    releaseDate: parseOptionalDate(row.releaseDate ?? ""),
    externalUrl: sanitizeExternalUrl(row.externalUrl ?? ""),
    personalRating: parseOptionalRating(row.personalRating ?? ""),
    isFavorite: parseOptionalBoolean(row.isFavorite ?? ""),
    genres: split.genres,
    tags: [
      ...new Set([
        ...normalizeCanonicalTagsForMediaType(mediaType, split.tags),
        ...parseCanonicalTags(row.tags ?? "", mediaType),
      ]),
    ],
    credits: parseCreditsFromCsvRow(row),
  };
}

export function parseCanonicalGenres(
  values: Array<FormDataEntryValue | string>,
  mediaType: MediaType,
) {
  const genres = values
    .flatMap((value) => splitNames(value))
    .map((value) => {
      const genre = normalizeGenreName(value, mediaType);
      if (!genre) throw new Error(`Invalid genre for ${mediaType}: ${value}`);
      return genre;
    });
  if (genres.length > MAX_GENRES_PER_ITEM) {
    throw new Error(
      `A media item can have at most ${MAX_GENRES_PER_ITEM} genres.`,
    );
  }
  return normalizeGenresForMediaType(mediaType, genres);
}

export function parseGenres(
  value: FormDataEntryValue | string | null,
  mediaType: MediaType,
) {
  const genres = normalizeGenresForMediaType(mediaType, splitNames(value));
  return genres;
}

export function parseCanonicalTags(
  value: FormDataEntryValue | string | null,
  mediaType: MediaType,
) {
  return normalizeCanonicalTagsForMediaType(mediaType, splitNames(value));
}

export function parseSelectedTags(value: FormDataEntryValue | string | null) {
  return [
    ...new Map(
      splitNames(value)
        .map(normalizeTagName)
        .filter(Boolean)
        .map((name) => [normalizeTagKey(name), name]),
    ).values(),
  ];
}

function parseCreditsFromFormData(
  formData: FormData,
  mediaType: MediaType,
): CreditInput[] {
  return CREDIT_ROLES_BY_MEDIA_TYPE[mediaType].map((role) =>
    mediaCredit(role, formData.get(roleFieldName(role))),
  );
}

function parseCreditsFromCsvRow(row: CsvMediaRow): CreditInput[] {
  return [
    mediaCredit("DIRECTOR", row.directors ?? ""),
    mediaCredit("CREATOR", row.creators ?? ""),
    mediaCredit("DEVELOPER", row.developers ?? ""),
    mediaCredit("PUBLISHER", row.publishers ?? ""),
  ].filter((credit) => credit.names.length > 0);
}

function mediaCredit(
  role: CreditInput["role"],
  value: FormDataEntryValue | string | null,
): CreditInput {
  return {
    role,
    kind: creditKindForRole(role),
    names: splitCreditNames(value),
  };
}

function roleFieldName(role: CreditInput["role"]) {
  if (role === "DIRECTOR") return "directorCredits";
  if (role === "CREATOR") return "creatorCredits";
  if (role === "DEVELOPER") return "developerCredits";
  if (role === "PUBLISHER") return "publisherCredits";
  if (role === "ACTOR") return "actorCredits";
  return "credits";
}

function parseOptionalBoolean(value: string) {
  const raw = value.trim().toLowerCase();
  if (!raw) return false;
  if (["true", "yes", "y", "1", "favorite"].includes(raw)) return true;
  if (["false", "no", "n", "0"].includes(raw)) return false;
  throw new Error(`Invalid boolean: ${value}`);
}

export function parseOptionalRating(value: FormDataEntryValue | string | null) {
  const parsed = parseOptionalNumber(value);
  if (parsed == null) return null;
  if (parsed < 0 || parsed > 10) {
    throw new Error(`Rating must be between 0 and 10: ${parsed}`);
  }
  return parsed;
}

export function assertExportVersion(
  value: unknown,
): asserts value is { version: 1 } {
  if (
    !value ||
    typeof value !== "object" ||
    (value as { version?: unknown }).version !== 1
  ) {
    throw new Error("Unsupported Medialy export version.");
  }
}
