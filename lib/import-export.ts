import {
  ImportStatus,
  type MediaType,
  type Prisma,
  type PrismaClient,
} from "@prisma/client";
import ExcelJS from "exceljs";
import {
  addImportedCredits,
  addImportedTaxonomy,
  mediaMutationData,
  mediaMutationDataWithUniqueTitle,
  mediaReleaseYear,
  mediaTitleKey,
  upsertMediaRelations,
  userMediaMutationData,
} from "@/lib/media";
import { prisma } from "@/lib/prisma";
import {
  importSeasonState,
  rollupShowForUser,
  type ExportedSeason,
} from "@/lib/db/season-tracking";
import { recomputeMediaScores } from "@/lib/scoring/recompute";
import { requireUser, requireUserId } from "@/lib/user";
import { upsertUserMedia } from "@/lib/db/user-media";
import { parseCompletedAtInput } from "@/lib/completion";
import type {
  CsvMediaRow,
  ImportPreview,
  ImportResult,
  LetterboxdImportRole,
  MediaFormInput,
  MediaImportField,
  MediaImportMapping,
  MedialyExport,
  TabularMediaRows,
} from "@/lib/types";
import {
  assertExportVersion,
  mediaFormInputFromCsvRow,
  sanitizeExternalUrl,
} from "@/lib/validation";
import { titleEqualsSubtitleAware } from "@/lib/text-normalization";
import { VISIBLE_MEDIA_TYPES } from "@/lib/media-types";

type PrismaLike = PrismaClient | Prisma.TransactionClient;

export const MEDIA_IMPORT_FIELDS: Array<{
  key: MediaImportField;
  label: string;
  required: boolean;
  aliases: string[];
}> = [
  {
    key: "title",
    label: "Title",
    required: true,
    aliases: ["title", "name", "media title"],
  },
  {
    key: "mediaType",
    label: "Media type",
    required: true,
    aliases: ["media type", "type", "format"],
  },
  {
    key: "status",
    label: "Status",
    required: false,
    aliases: ["status", "state"],
  },
  {
    key: "personalRating",
    label: "Personal rating",
    required: false,
    aliases: ["personal rating", "rating", "score"],
  },
  {
    key: "isFavorite",
    label: "Favorite",
    required: false,
    aliases: ["favorite", "is favorite", "favourite"],
  },
  {
    key: "originalTitle",
    label: "Original title",
    required: false,
    aliases: ["original title", "alternate title"],
  },
  {
    key: "releaseDate",
    label: "Release date",
    required: false,
    aliases: ["release date", "released", "year"],
  },
  {
    key: "genres",
    label: "Genres",
    required: false,
    aliases: ["genres", "genre"],
  },
  { key: "tags", label: "Tags", required: false, aliases: ["tags", "tag"] },
  {
    key: "description",
    label: "Description",
    required: false,
    aliases: ["description", "notes", "summary"],
  },
  {
    key: "externalUrl",
    label: "External URL",
    required: false,
    aliases: ["external url", "url", "link"],
  },
  {
    key: "directors",
    label: "Directors",
    required: false,
    aliases: ["directors", "director", "directed by"],
  },
  {
    key: "creators",
    label: "Creators",
    required: false,
    aliases: ["creators", "creator", "created by"],
  },
  {
    key: "developers",
    label: "Developers",
    required: false,
    aliases: ["developers", "developer", "developed by"],
  },
  {
    key: "publishers",
    label: "Publishers",
    required: false,
    aliases: ["publishers", "publisher", "published by"],
  },
];

export const MEDIA_IMPORT_CORE_FIELDS: MediaImportField[] = [
  "title",
  "mediaType",
  "status",
  "personalRating",
  "isFavorite",
];

export const MEDIA_IMPORT_ADVANCED_FIELDS: MediaImportField[] = [
  "originalTitle",
  "releaseDate",
  "genres",
  "tags",
  "directors",
  "creators",
  "developers",
  "publishers",
  "description",
  "externalUrl",
];

const mediaImportTemplateRows = [
  ["Heat", "MOVIE", "WATCHLIST", 9, "yes"],
  [
    "The Legend of Zelda: Breath of the Wild",
    "VIDEO_GAME",
    "BACKLOG",
    "",
    "no",
  ],
];

export async function buildJsonExport(): Promise<MedialyExport> {
  const userId = await requireUserId();
  const [media, genres, tags, comparisons, notes, lists] = await Promise.all([
    prisma.mediaItem.findMany({
      where: { userMedia: { some: { userId } } },
      include: {
        genres: { include: { genre: true } },
        tags: { include: { tag: true } },
        credits: { include: { contributor: true }, orderBy: { order: "asc" } },
        userMedia: { where: { userId }, take: 1 },
        // A show's seasons, with your state for each and their critic scores.
        seasons: {
          orderBy: { number: "asc" },
          include: {
            userSeasons: { where: { userId }, take: 1 },
            externalRatings: true,
          },
        },
      },
    }),
    prisma.genre.findMany(),
    prisma.tag.findMany(),
    prisma.pairwiseComparison.findMany({ where: { userId } }),
    prisma.note.findMany({ where: { userId } }),
    prisma.customList.findMany({
      where: { userId },
      include: { items: true, sections: true },
    }),
  ]);

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    media,
    genres,
    tags,
    comparisons,
    notes,
    lists,
    importJobs: [],
  };
}

export async function buildMediaImportTemplateXlsx() {
  const headers = MEDIA_IMPORT_CORE_FIELDS;
  const workbook = new ExcelJS.Workbook();
  const mediaSheet = workbook.addWorksheet("Media");
  const instructionsSheet = workbook.addWorksheet("Instructions");

  mediaSheet.addRows([headers, ...mediaImportTemplateRows]);
  instructionsSheet.addRows([
    ["Field", "Required", "Accepted values / format"],
    ["title", "Yes", "Any non-empty title"],
    ["mediaType", "Yes", VISIBLE_MEDIA_TYPES.join(", ")],
    [
      "status",
      "No",
      "UNTRACKED, WATCHLIST, BACKLOG, IN_PROGRESS, COMPLETED, DROPPED, PAUSED",
    ],
    ["personalRating", "No", "Number"],
    ["isFavorite", "No", "yes/no or true/false"],
  ]);

  mediaSheet.columns = headers.map(() => ({ width: 18 }));
  instructionsSheet.columns = [{ width: 18 }, { width: 12 }, { width: 70 }];

  return Buffer.from(await workbook.xlsx.writeBuffer());
}

export function buildMediaImportTemplateCsv() {
  const headers = MEDIA_IMPORT_CORE_FIELDS;
  return [headers, ...mediaImportTemplateRows]
    .map((row) => row.map(csvEscape).join(","))
    .join("\n");
}

export async function buildMediaCsvExport() {
  const userId = await requireUserId();
  const items = await prisma.mediaItem.findMany({
    where: { userMedia: { some: { userId } } },
    include: {
      genres: { include: { genre: true } },
      tags: { include: { tag: true } },
      credits: { include: { contributor: true }, orderBy: { order: "asc" } },
      userMedia: { where: { userId }, take: 1 },
    },
    orderBy: { title: "asc" },
  });
  const header = [
    "title",
    "mediaType",
    "status",
    "releaseDate",
    "personalRating",
    "genres",
    "tags",
    "directors",
    "creators",
    "developers",
    "publishers",
    "description",
    "externalUrl",
    "completedAt",
  ];
  const rows = items.map((item) => {
    const um = item.userMedia[0];
    return [
      item.title,
      item.mediaType,
      um?.status ?? "UNTRACKED",
      formatDate(item.releaseDate),
      um?.personalRating ?? "",
      item.genres.map((entry) => entry.genre.name).join(";"),
      item.tags.map((entry) => entry.tag.name).join(";"),
      creditNames(item.credits, "DIRECTOR"),
      creditNames(item.credits, "CREATOR"),
      creditNames(item.credits, "DEVELOPER"),
      creditNames(item.credits, "PUBLISHER"),
      item.description ?? "",
      item.externalUrl ?? "",
      formatDate(um?.completedAt ?? null),
    ]
      .map(csvEscape)
      .join(",");
  });

  return [header.join(","), ...rows].join("\n");
}

export function parseMediaCsv(input: string): CsvMediaRow[] {
  return mapTabularMediaRows(parseMediaCsvTabular(input));
}

export function parseMediaCsvTabular(input: string): TabularMediaRows {
  const rows = parseCsvRows(input);
  const [header, ...body] = rows;
  if (!header) return { headers: [], rows: [] };
  const keys = header.map((key) => key.trim());

  const records = body
    .filter((row) => row.some((cell) => cell.trim()))
    .map((row) =>
      Object.fromEntries(keys.map((key, index) => [key, row[index] ?? ""])),
    );

  return { headers: keys, rows: records };
}

export async function parseMediaXlsx(
  input: ArrayBuffer | Uint8Array,
): Promise<TabularMediaRows> {
  const workbook = new ExcelJS.Workbook();
  const loadWorkbook = workbook.xlsx.load as (
    buffer: unknown,
  ) => Promise<ExcelJS.Workbook>;
  await loadWorkbook.call(workbook.xlsx, toBuffer(input));
  const sheet = workbook.worksheets[0];
  if (!sheet) return { headers: [], rows: [] };

  const rows: unknown[][] = [];
  sheet.eachRow((row) => {
    rows.push(rowValues(row));
  });

  const [header, ...body] = rows;
  if (!header) return { headers: [], rows: [] };
  const headers = header.map((value) => stringifyCell(value).trim());
  const records = body
    .filter((row) => row.some((cell) => stringifyCell(cell).trim()))
    .map((row) =>
      Object.fromEntries(
        headers.map((key, index) => [key, stringifyCell(row[index])]),
      ),
    );

  return { headers, rows: records };
}

export function suggestMediaImportMapping(
  headers: string[],
): MediaImportMapping {
  const normalizedHeaders = new Map(
    headers.map((header) => [normalizeHeader(header), header]),
  );

  return Object.fromEntries(
    MEDIA_IMPORT_FIELDS.map((field) => [
      field.key,
      field.aliases
        .map(normalizeHeader)
        .map((alias) => normalizedHeaders.get(alias))
        .find(Boolean) ?? "",
    ]),
  ) as MediaImportMapping;
}

export function mapTabularMediaRows(
  tabular: TabularMediaRows,
  mapping = suggestMediaImportMapping(tabular.headers),
) {
  return tabular.rows.map(
    (row) =>
      Object.fromEntries(
        MEDIA_IMPORT_FIELDS.map((field) => [
          field.key,
          mapping[field.key] ? (row[mapping[field.key] as string] ?? "") : "",
        ]),
      ) as CsvMediaRow,
  );
}

export function mapLetterboxdRows(
  tabular: TabularMediaRows,
  role: LetterboxdImportRole,
): MediaFormInput[] {
  return tabular.rows.map((row) => mediaInputFromLetterboxdRow(row, role));
}

export function parseLetterboxdRowsForImport(
  tabular: TabularMediaRows,
  role: LetterboxdImportRole,
) {
  const rows: MediaFormInput[] = [];
  const errors: ImportPreview["errors"] = [];

  tabular.rows.forEach((row, index) => {
    try {
      rows.push(mediaInputFromLetterboxdRow(row, role));
    } catch (error) {
      errors.push({
        row: index + 2,
        message: error instanceof Error ? error.message : "Invalid row.",
      });
    }
  });

  return { rows, errors };
}

export function mediaInputFromLetterboxdRow(
  row: Record<string, string>,
  role: LetterboxdImportRole,
): MediaFormInput {
  const title = readLetterboxdCell(row, "Name");
  if (!title) throw new Error("Name is required.");

  const year = readLetterboxdCell(row, "Year");
  const uri =
    readLetterboxdCell(row, "Letterboxd URI") ||
    readLetterboxdCell(row, "LetterboxdURI");
  const addedDate = readLetterboxdCell(row, "Date");
  const rating = readLetterboxdCell(row, "Rating");
  const metadata = {
    letterboxd: {
      ...(year ? { year } : {}),
      ...(uri ? { uri } : {}),
      ...(addedDate ? { addedDate } : {}),
      sourceStatus: role,
    },
  };

  return {
    title,
    originalTitle: "",
    mediaType: "MOVIE",
    status: role === "watchlist" ? "WATCHLIST" : "COMPLETED",
    description: "",
    releaseDate: parseLetterboxdYear(year),
    externalUrl: sanitizeExternalUrl(uri),
    metadataJson: JSON.stringify(metadata),
    personalRating: rating ? parseLetterboxdRating(rating) : null,
    // Letterboxd's "Date" is when the row was logged — for watched.csv and
    // ratings.csv that is the day you marked it watched, which is the closest
    // thing to a completion date an export carries.
    completedAt:
      role === "watchlist" ? null : (parseCompletedAtInput(addedDate) ?? null),
    isFavorite: false,
    genres: [],
    tags: [],
    credits: [],
  };
}

export type LetterboxdBundleInput = {
  watchlist?: string;
  watched?: string;
  ratings?: string;
};

export function parseLetterboxdBundleForImport(bundle: LetterboxdBundleInput) {
  const errors: ImportPreview["errors"] = [];
  const byKey = new Map<string, { input: MediaFormInput; priority: number }>();

  const ingest = (
    csv: string | undefined,
    role: LetterboxdImportRole,
    priority: number,
    label: string,
  ) => {
    if (!csv) return;
    const tabular = parseMediaCsvTabular(csv);
    tabular.rows.forEach((row, index) => {
      try {
        const input = mediaInputFromLetterboxdRow(row, role);
        const key = letterboxdMergeKey(input, row);
        const existing = byKey.get(key);
        if (!existing || priority > existing.priority) {
          byKey.set(key, {
            input: mergeLetterboxdInputs(existing?.input, input),
            priority,
          });
        } else {
          byKey.set(key, {
            input: mergeLetterboxdInputs(existing.input, input),
            priority: existing.priority,
          });
        }
      } catch (error) {
        errors.push({
          row: index + 2,
          message: `${label}: ${
            error instanceof Error ? error.message : "Invalid row."
          }`,
        });
      }
    });
  };

  ingest(bundle.watchlist, "watchlist", 0, "watchlist.csv");
  ingest(bundle.watched, "watched", 1, "watched.csv");
  ingest(bundle.ratings, "watched", 2, "ratings.csv");

  return { rows: Array.from(byKey.values(), (entry) => entry.input), errors };
}

function letterboxdMergeKey(
  input: MediaFormInput,
  row: Record<string, string>,
) {
  const uri =
    readLetterboxdCell(row, "Letterboxd URI") ||
    readLetterboxdCell(row, "LetterboxdURI");
  if (uri) return `uri:${uri.toLowerCase()}`;
  const year = readLetterboxdCell(row, "Year");
  return `title:${input.title.trim().toLowerCase()}|${year}`;
}

function mergeLetterboxdInputs(
  previous: MediaFormInput | undefined,
  next: MediaFormInput,
): MediaFormInput {
  if (!previous) return next;
  return {
    ...previous,
    ...next,
    personalRating: next.personalRating ?? previous.personalRating,
    externalUrl: next.externalUrl || previous.externalUrl,
    releaseDate: next.releaseDate ?? previous.releaseDate,
    completedAt: next.completedAt ?? previous.completedAt,
  };
}

/**
 * Previews only report create/match counts, so they read the cached catalog
 * instead of scanning `MediaItem` on every upload. The import itself still
 * matches against fresh rows via `ImportMediaIndex`. Imported dynamically to
 * keep `next/cache` out of the Vitest module graph.
 */
async function getCatalogForPreview() {
  const { getCatalogItems } = await import("@/lib/db/catalog");
  return getCatalogItems();
}

export async function previewLetterboxdImport(
  rows: MediaFormInput[],
  initialErrors: ImportPreview["errors"] = [],
): Promise<ImportPreview> {
  const existing = await getCatalogForPreview();
  const existingUrls = new Set(
    existing.map((item) => item.externalUrl).filter(Boolean),
  );
  const parsed: MediaFormInput[] = [];
  const errors: ImportPreview["errors"] = [...initialErrors];
  let creates = 0;
  let updates = 0;

  rows.forEach((input, index) => {
    try {
      if (!input.title) throw new Error("Name is required.");
      parsed.push(input);
      if (
        (input.externalUrl && existingUrls.has(input.externalUrl)) ||
        existing.some(
          (item) =>
            isCompatibleTitleMatch(input, item) ||
            isSubtitleTolerantMatch(input, item),
        )
      ) {
        updates += 1;
      } else {
        creates += 1;
      }
    } catch (error) {
      errors.push({
        row: index + 2,
        message: error instanceof Error ? error.message : "Invalid row.",
      });
    }
  });

  return { valid: errors.length === 0, creates, updates, errors, rows: parsed };
}

export async function previewMediaImport(
  rows: CsvMediaRow[],
): Promise<ImportPreview> {
  const existing = await getCatalogForPreview();
  const existingUrls = new Set(
    existing.map((item) => item.externalUrl).filter(Boolean),
  );
  const parsed: MediaFormInput[] = [];
  const errors: ImportPreview["errors"] = [];
  let creates = 0;
  let updates = 0;

  rows.forEach((row, index) => {
    try {
      const input = mediaFormInputFromCsvRow(row);
      parsed.push(input);
      if (
        (input.externalUrl && existingUrls.has(input.externalUrl)) ||
        existing.some(
          (item) =>
            isCompatibleTitleMatch(input, item) ||
            isSubtitleTolerantMatch(input, item),
        )
      )
        updates += 1;
      else creates += 1;
    } catch (error) {
      errors.push({
        row: index + 2,
        message: error instanceof Error ? error.message : "Invalid row.",
      });
    }
  });

  return { valid: errors.length === 0, creates, updates, errors, rows: parsed };
}

export async function importMediaRows(
  rows: MediaFormInput[],
  fileName?: string,
): Promise<ImportResult> {
  return importMediaRowsWithSource(rows, "CSV", fileName);
}

export async function importMediaRowsWithSource(
  rows: MediaFormInput[],
  sourceType: "CSV" | "XLSX",
  fileName?: string,
): Promise<ImportResult> {
  const importer = await requireImporter();
  const userId = importer.userId;
  const errors: ImportResult["errors"] = [];
  const mediaIndex = new ImportMediaIndex();
  let importedCount = 0;

  for (const [index, input] of rows.entries()) {
    try {
      const { media, isNew } = await upsertImportedMedia(
        input,
        importer,
        mediaIndex,
      );
      await writeImportedRelations(media.id, input, isNew, importer);
      await recomputeMediaScores(media.id, userId);
      importedCount += 1;
    } catch (error) {
      errors.push({
        row: index + 2,
        message: error instanceof Error ? error.message : "Import failed.",
      });
    }
  }

  await prisma.importJob.create({
    data: {
      userId,
      sourceType,
      fileName,
      status:
        errors.length === 0
          ? ImportStatus.SUCCESS
          : importedCount > 0
            ? ImportStatus.PARTIAL
            : ImportStatus.FAILED,
      importedCount,
      skippedCount: errors.length,
      errorJson: errors.length > 0 ? JSON.stringify(errors) : null,
    },
  });

  return { importedCount, skippedCount: errors.length, errors };
}

export async function importLetterboxdRows(
  rows: MediaFormInput[],
  fileName?: string,
): Promise<ImportResult> {
  const importer = await requireImporter();
  const userId = importer.userId;
  const errors: ImportResult["errors"] = [];
  const mediaIndex = new ImportMediaIndex();
  let importedCount = 0;

  for (const [index, input] of rows.entries()) {
    try {
      const { media, isNew } = await upsertImportedMedia(
        input,
        importer,
        mediaIndex,
        "fill-blanks",
      );
      await writeImportedRelations(media.id, input, isNew, importer);
      await recomputeMediaScores(media.id, userId);
      importedCount += 1;
    } catch (error) {
      errors.push({
        row: index + 2,
        message: error instanceof Error ? error.message : "Import failed.",
      });
    }
  }

  await prisma.importJob.create({
    data: {
      userId,
      sourceType: "CSV",
      fileName,
      status:
        errors.length === 0
          ? ImportStatus.SUCCESS
          : importedCount > 0
            ? ImportStatus.PARTIAL
            : ImportStatus.FAILED,
      importedCount,
      skippedCount: errors.length,
      errorJson: errors.length > 0 ? JSON.stringify(errors) : null,
    },
  });

  return { importedCount, skippedCount: errors.length, errors };
}

export async function importJsonExport(
  input: unknown,
  fileName?: string,
): Promise<ImportResult> {
  assertExportVersion(input);
  const bundle = input as MedialyExport;
  const importer = await requireImporter();
  const userId = importer.userId;
  const errors: ImportResult["errors"] = [];
  const mediaIndex = new ImportMediaIndex();
  let importedCount = 0;

  for (const [index, raw] of bundle.media.entries()) {
    const item = raw as {
      title?: string;
      mediaType?: string;
      status?: string;
      description?: string | null;
      releaseDate?: string | Date | null;
      personalRating?: number | null;
      externalUrl?: string | null;
      genres?: Array<{ genre?: { name?: string } }>;
      tags?: Array<{ tag?: { name?: string } }>;
      credits?: Array<{
        role?: string;
        contributor?: { name?: string; kind?: string };
      }>;
      // Your own state, as `buildJsonExport` writes it.
      userMedia?: Array<{
        status?: string;
        personalRating?: number | null;
        personalRatingManual?: boolean;
        isFavorite?: boolean;
      }>;
      seasons?: ExportedSeason[];
    };
    // The export nests your status and rating under `userMedia`; older
    // readers looked for them on the item itself and so restored nothing.
    const own = item.userMedia?.[0];
    const status = own?.status ?? item.status;
    // A rating that came from the show's seasons is rebuilt from them below,
    // rather than restored as one you typed.
    const fromSeasons =
      own?.personalRatingManual === false && Boolean(item.seasons?.length);
    const personalRating = fromSeasons
      ? null
      : own?.personalRating !== undefined
        ? own.personalRating
        : item.personalRating;
    try {
      const input = mediaFormInputFromCsvRow({
        title: item.title ?? "",
        mediaType: item.mediaType ?? "",
        status: status ?? "UNTRACKED",
        isFavorite: own?.isFavorite ? "yes" : "",
        releaseDate: item.releaseDate
          ? String(item.releaseDate).slice(0, 10)
          : "",
        personalRating: personalRating == null ? "" : String(personalRating),
        description: item.description ?? "",
        externalUrl: item.externalUrl ?? "",
        genres:
          item.genres
            ?.map((entry) => entry.genre?.name)
            .filter(Boolean)
            .join(";") ?? "",
        tags:
          item.tags
            ?.map((entry) => entry.tag?.name)
            .filter(Boolean)
            .join(";") ?? "",
        directors: jsonCreditNames(item.credits, "DIRECTOR"),
        creators: jsonCreditNames(item.credits, "CREATOR"),
        developers: jsonCreditNames(item.credits, "DEVELOPER"),
        publishers: jsonCreditNames(item.credits, "PUBLISHER"),
      });
      const { media, isNew } = await upsertImportedMedia(
        input,
        importer,
        mediaIndex,
      );
      await writeImportedRelations(media.id, input, isNew, importer);
      if (input.mediaType === "TV_SHOW" && item.seasons?.length) {
        await importSeasonState(userId, media.id, item.seasons, isNew);
        if (fromSeasons) await rollupShowForUser(userId, media.id);
      }
      await recomputeMediaScores(media.id, userId);
      importedCount += 1;
    } catch (error) {
      errors.push({
        row: index + 1,
        message: error instanceof Error ? error.message : "Import failed.",
      });
    }
  }

  await prisma.importJob.create({
    data: {
      userId,
      sourceType: "JSON",
      fileName,
      status:
        errors.length === 0
          ? "SUCCESS"
          : importedCount > 0
            ? "PARTIAL"
            : "FAILED",
      importedCount,
      skippedCount: errors.length,
      errorJson: errors.length > 0 ? JSON.stringify(errors) : null,
    },
  });

  return { importedCount, skippedCount: errors.length, errors };
}

function formatDate(value: Date | null) {
  return value ? value.toISOString().slice(0, 10) : "";
}

function creditNames(
  credits: Array<{
    role: string;
    order: number;
    contributor: { name: string };
  }>,
  role: string,
) {
  return credits
    .filter((credit) => credit.role === role)
    .sort((first, second) => first.order - second.order)
    .map((credit) => credit.contributor.name)
    .join(";");
}

function jsonCreditNames(
  credits:
    | Array<{
        role?: string;
        contributor?: { name?: string };
      }>
    | undefined,
  role: string,
) {
  return (
    credits
      ?.filter((credit) => credit.role === role)
      .map((credit) => credit.contributor?.name)
      .filter(Boolean)
      .join(";") ?? ""
  );
}

type UserMediaStrategy = "overwrite" | "fill-blanks";

/**
 * Who is importing. An import is the one path where an ordinary user's file
 * reaches the shared catalog without admin review, so what it may write there
 * depends on this:
 *
 *   - anyone may *create* an item that isn't in the catalog yet. It is stamped
 *     with `createdById`, which puts it in the admin review queue;
 *   - only an admin's import may touch an item that already exists, and then
 *     only to fill blank fields and add taxonomy/credits — never to replace a
 *     value that is already there;
 *   - a non-admin import that matches an existing item writes the importer's
 *     own `UserMedia` (status, rating, favorite) and nothing else.
 */
export type Importer = { userId: string; isAdmin: boolean };

async function requireImporter(): Promise<Importer> {
  const user = await requireUser();
  return { userId: user.id, isAdmin: user.isAdmin };
}

/**
 * Writes genres/tags/credits from an import row, choosing semantics based on
 * whether the matched MediaItem already existed:
 *   - new item: replace-all (the standard form-submit behavior)
 *   - existing item: additive union — never delete what the user already has
 *     on the item. This protects curated data when a re-import (e.g. a fresh
 *     Letterboxd CSV) carries no genre / tag / credit data.
 */
async function writeImportedRelations(
  mediaId: string,
  input: MediaFormInput,
  isNew: boolean,
  importer: Importer,
) {
  if (isNew) {
    await upsertMediaRelations(mediaId, input);
    return;
  }
  // Existing shared item: only an admin's import may add to it.
  if (!importer.isAdmin) return;
  await addImportedTaxonomy(mediaId, input.genres, input.tags, input.mediaType);
  await addImportedCredits(mediaId, input.credits ?? []);
}

async function upsertImportedMedia(
  input: MediaFormInput,
  importer: Importer,
  index: ImportMediaIndex,
  userMediaStrategy: UserMediaStrategy = "overwrite",
): Promise<{ media: { id: string }; isNew: boolean }> {
  const { userId } = importer;
  return prisma.$transaction(async (tx) => {
    const existing = await findExistingImportedMedia(tx, input, index);

    if (existing) {
      // See `Importer`: a non-admin match leaves the catalog row untouched.
      if (importer.isAdmin) {
        const current = await tx.mediaItem.findUnique({
          where: { id: existing.id },
        });
        if (current) {
          const updated = await tx.mediaItem.update({
            where: { id: existing.id },
            data: blankFillsForImport(input, current),
          });
          index.register(updated);
        }
      }
      await upsertUserMediaWithStrategy(
        tx,
        userId,
        existing.id,
        input,
        userMediaStrategy,
      );
      return { media: { id: existing.id }, isNew: false };
    }

    const data = await mediaMutationDataWithUniqueTitle(tx, input, undefined, {
      candidates: await index.candidatesFor(tx, input.mediaType),
    });
    // Provenance: `createdById` is what lands the item in the admin review
    // queue.
    const created = await tx.mediaItem.create({
      data: { ...data, createdById: userId },
    });
    index.register(created);
    await upsertUserMediaWithStrategy(
      tx,
      userId,
      created.id,
      input,
      userMediaStrategy,
    );
    return { media: created, isNew: true };
  });
}

/**
 * Scalar `MediaItem` fields an admin import may write onto a row it matched:
 * only values that are blank on the existing item. `title` and `mediaType` are
 * deliberately absent — a match can be fuzzy ("Wake Up Dead Man" against the
 * subtitled title), and an import must never rename the catalog item it matched.
 *
 * `metadataJson` is merged per top-level namespace (`letterboxd`, `tmdb`, …):
 * a namespace the item already has is kept as-is, new ones are added.
 */
export function blankFillsForImport(
  input: MediaFormInput,
  existing: {
    originalTitle: string | null;
    description: string | null;
    externalUrl: string | null;
    releaseDate: Date | null;
    metadataJson: string | null;
  },
) {
  const base = mediaMutationData(input);
  const keep = <T>(existingValue: T, incoming: T) =>
    existingValue == null || existingValue === "" ? incoming : existingValue;
  return {
    originalTitle: keep(existing.originalTitle, base.originalTitle),
    description: keep(existing.description, base.description),
    externalUrl: keep(existing.externalUrl, base.externalUrl),
    releaseDate: existing.releaseDate ?? base.releaseDate,
    metadataJson: mergeMetadataJson(existing.metadataJson, base.metadataJson),
  };
}

function mergeMetadataJson(
  existing: string | null,
  incoming: string | null | undefined,
) {
  if (!incoming) return existing ?? null;
  if (!existing) return incoming;
  try {
    const a = JSON.parse(existing);
    const b = JSON.parse(incoming);
    if (
      a &&
      b &&
      typeof a === "object" &&
      typeof b === "object" &&
      !Array.isArray(a) &&
      !Array.isArray(b)
    ) {
      // Existing namespaces win; the import only contributes new ones.
      return JSON.stringify({ ...b, ...a });
    }
  } catch {
    // fall through
  }
  return existing;
}

async function upsertUserMediaWithStrategy(
  tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
  userId: string,
  mediaId: string,
  input: MediaFormInput,
  strategy: UserMediaStrategy,
) {
  if (strategy === "overwrite") {
    await upsertUserMedia(userId, mediaId, userMediaMutationData(input), tx);
    return;
  }

  const existing = await tx.userMedia.findUnique({
    where: { userId_mediaId: { userId, mediaId } },
    select: {
      status: true,
      personalRating: true,
      isFavorite: true,
      completedAt: true,
      completedAtUnsure: true,
    },
  });
  const incoming = userMediaMutationData(input);
  const status =
    existing && existing.status !== "UNTRACKED"
      ? existing.status
      : incoming.status;
  // Fill a blank completion date only; a date the user set, or an explicit
  // "not sure", is theirs to keep.
  const completedAt =
    status === "COMPLETED" &&
    incoming.completedAt != null &&
    !existing?.completedAt &&
    !existing?.completedAtUnsure
      ? incoming.completedAt
      : undefined;
  const data = {
    status,
    // Fill a blank rating only. Writing the existing one back would stamp it
    // as typed (`withManualRatingFlag`) and freeze a season average.
    ...(existing?.personalRating == null &&
    incoming.personalRating !== undefined
      ? { personalRating: incoming.personalRating }
      : {}),
    isFavorite: existing
      ? existing.isFavorite || incoming.isFavorite
      : incoming.isFavorite,
    ...(completedAt ? { completedAt } : {}),
  };
  await upsertUserMedia(userId, mediaId, data, tx);
}

export type ImportCandidate = {
  id: string;
  title: string;
  mediaType: MediaType;
  externalUrl: string | null;
  releaseDate: Date | null;
};

/**
 * Per-import cache of the rows an incoming row is matched against.
 *
 * Dedupe matching is fuzzy (URL, then strict title+year, then subtitle-tolerant)
 * so it can't be expressed as a `where` clause — it needs the candidate list in
 * memory. Loading that list per row meant a 500-row CSV ran 500 full-table
 * scans; this loads it once per media type instead.
 *
 * Rows created or updated during the import are registered back into the cache,
 * so a file containing the same title twice still collapses to one item exactly
 * as it did when every row re-queried the table.
 */
export class ImportMediaIndex {
  private byType = new Map<MediaType, ImportCandidate[]>();

  async candidatesFor(client: PrismaLike, mediaType: MediaType) {
    const cached = this.byType.get(mediaType);
    if (cached) return cached;
    const rows = await client.mediaItem.findMany({
      where: { mediaType },
      select: {
        id: true,
        title: true,
        mediaType: true,
        externalUrl: true,
        releaseDate: true,
      },
    });
    this.byType.set(mediaType, rows);
    return rows;
  }

  /** Record a row this import just wrote so later rows can match against it. */
  register(item: ImportCandidate) {
    const list = this.byType.get(item.mediaType);
    if (!list) return;
    const existingAt = list.findIndex((row) => row.id === item.id);
    if (existingAt >= 0) list[existingAt] = item;
    else list.push(item);
  }
}

async function findExistingImportedMedia(
  client: PrismaLike,
  input: MediaFormInput,
  index: ImportMediaIndex,
) {
  const candidates = await index.candidatesFor(client, input.mediaType);
  const externalUrl = input.externalUrl?.trim();

  const byUrl = candidates.find(
    (item) => externalUrl && item.externalUrl === externalUrl,
  );
  if (byUrl) return byUrl;

  const strict = candidates.find((item) => isCompatibleTitleMatch(input, item));
  if (strict) return strict;

  const fuzzy = candidates.find((item) => isSubtitleTolerantMatch(input, item));
  if (fuzzy) {
    console.log(
      `[import] fuzzy title match: "${input.title}" → "${fuzzy.title}" (year ${mediaReleaseYear(input.releaseDate)})`,
    );
    return fuzzy;
  }
  return null;
}

function isCompatibleTitleMatch(
  input: MediaFormInput,
  item: {
    title: string;
    mediaType: string;
    releaseDate?: Date | string | null;
  },
) {
  if (
    mediaTitleKey(input.title, input.mediaType) !==
    mediaTitleKey(item.title, item.mediaType)
  ) {
    return false;
  }

  const inputYear = mediaReleaseYear(input.releaseDate);
  const itemYear = mediaReleaseYear(item.releaseDate);
  return !inputYear || !itemYear || inputYear === itemYear;
}

// Tier 3 dedup: matches "Wake Up Dead Man" against "Wake Up Dead Man: A
// Knives Out Mystery" when both sides have a year and those years are
// identical. The subtitle-aware comparator additionally guards against
// generic single-word merges (see lib/text-normalization).
function isSubtitleTolerantMatch(
  input: MediaFormInput,
  item: {
    title: string;
    mediaType: string;
    releaseDate?: Date | string | null;
  },
) {
  if (String(input.mediaType) !== String(item.mediaType)) return false;
  const inputYear = mediaReleaseYear(input.releaseDate);
  const itemYear = mediaReleaseYear(item.releaseDate);
  if (inputYear == null || itemYear == null) return false;
  if (inputYear !== itemYear) return false;
  return titleEqualsSubtitleAware(input.title, item.title);
}

function csvEscape(value: unknown) {
  const raw = String(value ?? "");
  // Prefix formula-trigger characters so spreadsheet apps treat the cell as
  // text rather than executing it (CSV formula injection / CWE-1236).
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (!/[",\n]/.test(safe)) return safe;
  return `"${safe.replaceAll('"', '""')}"`;
}

function normalizeHeader(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function stringifyCell(value: unknown) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (isRichTextCell(value))
    return value.richText.map((entry) => entry.text).join("");
  if (isTextCell(value)) return value.text;
  if (isFormulaCell(value)) return stringifyCell(value.result);
  return String(value ?? "").trim();
}

function toBuffer(input: ArrayBuffer | Uint8Array) {
  return input instanceof Uint8Array ? Buffer.from(input) : Buffer.from(input);
}

function rowValues(row: ExcelJS.Row) {
  const values = Array.isArray(row.values) ? row.values.slice(1) : [];
  return values.map((value) => value ?? "");
}

function isRichTextCell(
  value: unknown,
): value is { richText: Array<{ text: string }> } {
  return Boolean(
    value &&
    typeof value === "object" &&
    Array.isArray((value as { richText?: unknown }).richText),
  );
}

function isTextCell(value: unknown): value is { text: string } {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as { text?: unknown }).text === "string",
  );
}

function isFormulaCell(value: unknown): value is { result?: unknown } {
  return Boolean(value && typeof value === "object" && "result" in value);
}

function readLetterboxdCell(row: Record<string, string>, key: string) {
  const exact = row[key]?.trim();
  if (exact) return exact;
  const normalizedKey = normalizeHeader(key);
  const match = Object.entries(row).find(
    ([header]) => normalizeHeader(header) === normalizedKey,
  );
  return match?.[1]?.trim() ?? "";
}

function parseLetterboxdYear(value: string) {
  if (!/^\d{4}$/.test(value)) return null;
  return new Date(`${value}-01-01T00:00:00.000Z`);
}

function parseLetterboxdRating(value: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid rating: ${value}`);
  return parsed * 2;
}

function parseCsvRows(input: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    const next = input[index + 1];

    if (char === '"' && quoted && next === '"') {
      cell += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }

  row.push(cell);
  rows.push(row);
  return rows;
}
