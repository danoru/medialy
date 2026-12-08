/**
 * Sync TV seasons from TMDB into `MediaSeason` (docs/tv-seasons-plan.md).
 *
 * Each show is first linked to a TMDB id:
 *   1. a TMDB `externalUrl` (themoviedb.org/tv/{id}) is used as is;
 *   2. a TVMaze URL is mapped through TVMaze's TheTVDB / IMDb ids and TMDB's
 *      `find` endpoint;
 *   3. otherwise TMDB is searched by title and first-air year, and only a
 *      single exact match is accepted.
 * Title matches are split by how sure they are: same title and same year is
 * trusted; a match with no stored year to check, or a year 1–3 off, is listed
 * under "Needs a look" with TMDB's id, name and year, and is skipped unless
 * `--include-unsure` is passed. Shows that can't be linked are listed so they
 * can be linked by hand.
 *
 * Seasons are then reconciled with `planSyncSeasonChanges`: new seasons are
 * added, un-edited ones kept current, and hand-edited ones only have their
 * blanks filled (disagreements are printed, never written). Nothing is deleted.
 * With `--apply`, a TMDB URL found through steps 2–3 is stored on a show whose
 * `externalUrl` is blank; a curated link is never replaced.
 *
 * Dry run by default.
 *
 * Usage:
 *   pnpm run seasons:sync -- [--apply] [--links-only] [--active] [--include-unsure] [--limit <n>] [--title <text>]
 *
 *   --links-only  only report how each show links to TMDB; reads no seasons,
 *                 so it works before the MediaSeason migration is deployed
 *   --active      skip shows whose stored seasons all premiered over two
 *                 years ago (for routine re-runs after the first backfill)
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import {
  fetchTmdbTvSeasons,
  searchTmdbTvExact,
  tmdbTvIdFromTvmaze,
} from "../lib/metadata/providers";
import {
  planSyncSeasonChanges,
  tmdbTvIdFromUrl,
  tvmazeIdFromUrl,
  type SeasonPlan,
  type StoredSeason,
} from "../lib/seasons";

const prisma = new PrismaClient();

type Args = {
  apply: boolean;
  linksOnly: boolean;
  active: boolean;
  includeUnsure: boolean;
  limit: number | null;
  title: string | null;
};

type LinkMethod =
  | "tmdb-url"
  | "tvmaze"
  | "title-year"
  | "title-no-year"
  | "title-near-year"
  | "ambiguous"
  | "unmatched";

type Show = {
  id: string;
  title: string;
  releaseDate: Date | null;
  externalUrl: string | null;
};

const CONCURRENCY = 4;
const UNSURE_METHODS = new Set<LinkMethod>([
  "title-no-year",
  "title-near-year",
]);
const ACTIVE_WINDOW_MS = 2 * 365 * 24 * 60 * 60 * 1000;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.TMDB_BEARER_TOKEN) {
    throw new Error("TMDB_BEARER_TOKEN is not set.");
  }

  let shows: Show[] = await prisma.mediaItem.findMany({
    where: {
      mediaType: "TV_SHOW",
      ...(args.title
        ? { title: { contains: args.title, mode: "insensitive" as const } }
        : {}),
    },
    select: { id: true, title: true, releaseDate: true, externalUrl: true },
    orderBy: { title: "asc" },
    ...(args.limit ? { take: args.limit } : {}),
  });

  const storedByShow = new Map<string, StoredSeason[]>();
  if (!args.linksOnly) {
    const rows = await prisma.mediaSeason.findMany({
      where: { mediaId: { in: shows.map((show) => show.id) } },
      select: {
        id: true,
        mediaId: true,
        number: true,
        title: true,
        airDate: true,
        episodeCount: true,
        posterUrl: true,
        manuallyEdited: true,
      },
    });
    for (const { mediaId, ...row } of rows) {
      const list = storedByShow.get(mediaId) ?? [];
      list.push(row);
      storedByShow.set(mediaId, list);
    }
    if (args.active) {
      const cutoff = Date.now() - ACTIVE_WINDOW_MS;
      shows = shows.filter((show) => {
        const seasons = storedByShow.get(show.id) ?? [];
        if (seasons.length === 0) return true;
        return seasons.some(
          (season) =>
            season.airDate == null || season.airDate.getTime() >= cutoff,
        );
      });
    }
  }

  const counts: Record<LinkMethod, number> = {
    "tmdb-url": 0,
    tvmaze: 0,
    "title-year": 0,
    "title-no-year": 0,
    "title-near-year": 0,
    ambiguous: 0,
    unmatched: 0,
  };
  const unlinked: string[] = [];
  const unsure: string[] = [];
  const totals = {
    shows: shows.length,
    seasonsCreated: 0,
    seasonsUpdated: 0,
    conflicts: 0,
    linksStored: 0,
    fetchFailed: 0,
  };

  await forEachLimited(shows, CONCURRENCY, async (show) => {
    const year = show.releaseDate?.getUTCFullYear() ?? null;
    const { method, tmdbId, note } = await resolveTmdbId(show, year);
    counts[method] += 1;
    const isUnsure = UNSURE_METHODS.has(method);
    if (isUnsure) {
      unsure.push(
        `${show.title}${year ? ` (${year})` : " (no year)"} → TMDB ${tmdbId}: ${note}`,
      );
    }
    if (!tmdbId) {
      unlinked.push(
        `${method.padEnd(9)} ${show.title}${year ? ` (${year})` : ""}${note ? ` — ${note}` : ""}`,
      );
      return;
    }
    if (args.linksOnly) return;
    if (isUnsure && !args.includeUnsure) return;

    const fetched = await fetchTmdbTvSeasons(tmdbId);
    if (!fetched) {
      totals.fetchFailed += 1;
      console.log(`fetch failed: ${show.title} (tmdb ${tmdbId})`);
      return;
    }

    const plan = planSyncSeasonChanges(
      storedByShow.get(show.id) ?? [],
      fetched.seasons,
    );
    totals.seasonsCreated += plan.create.length;
    totals.seasonsUpdated += plan.update.length;
    totals.conflicts += plan.conflicts.length;
    logPlan(show.title, method, plan);

    const storeLink = method !== "tmdb-url" && !show.externalUrl?.trim();
    if (storeLink) totals.linksStored += 1;

    if (args.apply) {
      await applyPlan(show.id, plan);
      if (storeLink) {
        await prisma.mediaItem.updateMany({
          where: {
            id: show.id,
            OR: [{ externalUrl: null }, { externalUrl: "" }],
          },
          data: { externalUrl: `https://www.themoviedb.org/tv/${tmdbId}` },
        });
      }
    }
  });

  console.log("\nHow shows link to TMDB:");
  for (const [method, count] of Object.entries(counts)) {
    console.log(`  ${method.padEnd(12)} ${count}`);
  }
  if (unsure.length > 0) {
    console.log(
      `
Needs a look (${unsure.length}) — ${args.includeUnsure ? "included" : "skipped; pass --include-unsure once checked"}:`,
    );
    for (const line of unsure.sort()) console.log(`  ${line}`);
  }
  if (unlinked.length > 0) {
    console.log(`\nNot linked (${unlinked.length}) — link these by hand:`);
    for (const line of unlinked.sort()) console.log(`  ${line}`);
  }
  console.log(
    `\n${JSON.stringify({ dryRun: !args.apply, linksOnly: args.linksOnly, ...totals }, null, 2)}`,
  );
  if (!args.apply && !args.linksOnly) {
    console.log("Dry run: nothing written. Re-run with --apply to write.");
  }
}

async function resolveTmdbId(
  show: Show,
  year: number | null,
): Promise<{ method: LinkMethod; tmdbId: string | null; note?: string }> {
  const fromUrl = tmdbTvIdFromUrl(show.externalUrl);
  if (fromUrl) return { method: "tmdb-url", tmdbId: fromUrl };

  const tvmazeId = tvmazeIdFromUrl(show.externalUrl);
  if (tvmazeId) {
    const mapped = await tmdbTvIdFromTvmaze(tvmazeId);
    if (mapped) return { method: "tvmaze", tmdbId: mapped };
  }

  // "Doctor Who (2005)": the parenthesised year disambiguates; search without it.
  const suffix = /^(.*\S)\s*\((\d{4})\)$/.exec(show.title.trim());
  const searchTitle = suffix ? suffix[1] : show.title;
  const searchYear = suffix ? Number(suffix[2]) : year;

  let matches = await searchTmdbTvExact(searchTitle, searchYear);
  if (matches.length === 1) {
    const [match] = matches;
    return searchYear != null
      ? { method: "title-year", tmdbId: match.tmdbId }
      : {
          method: "title-no-year",
          tmdbId: match.tmdbId,
          note: `"${match.name}" ${match.year ?? "?"}`,
        };
  }
  if (matches.length === 0 && searchYear != null) {
    // Stored years are sometimes a local or later airing (BoJack 2017 for a
    // 2014 show). Accept the one exact-name match closest in year, within 3.
    const loose = (await searchTmdbTvExact(searchTitle, null))
      .filter(
        (match) => match.year != null && Math.abs(match.year - searchYear) <= 3,
      )
      .sort(
        (a, b) =>
          Math.abs(a.year! - searchYear) - Math.abs(b.year! - searchYear),
      );
    const [best, runnerUp] = loose;
    if (
      best &&
      (!runnerUp ||
        Math.abs(runnerUp.year! - searchYear) >
          Math.abs(best.year! - searchYear))
    ) {
      return {
        method: "title-near-year",
        tmdbId: best.tmdbId,
        note: `"${best.name}" ${best.year}`,
      };
    }
    matches = loose;
  }
  if (matches.length > 1) {
    return {
      method: "ambiguous",
      tmdbId: null,
      note: matches
        .map((match) => `${match.tmdbId} ${match.name} ${match.year ?? "?"}`)
        .join("; "),
    };
  }
  return {
    method: "unmatched",
    tmdbId: null,
    note: tvmazeId ? "TVMaze link found no TMDB match" : undefined,
  };
}

async function applyPlan(mediaId: string, plan: SeasonPlan) {
  // Same writes as `applySeasonPlan` in lib/db/seasons.ts, on this script's
  // own client (that module uses the app's shared one).
  for (const entry of plan.update) {
    await prisma.mediaSeason.update({
      where: { id: entry.id },
      data: entry.data,
    });
  }
  if (plan.create.length > 0) {
    await prisma.mediaSeason.createMany({
      data: plan.create.map((entry) => ({ mediaId, ...entry })),
      skipDuplicates: true,
    });
  }
}

function logPlan(title: string, method: LinkMethod, plan: SeasonPlan) {
  const parts: string[] = [];
  if (plan.create.length > 0) {
    parts.push(`+${plan.create.map((season) => season.number).join(",")}`);
  }
  if (plan.update.length > 0) {
    parts.push(
      `~${plan.update.map((entry) => `${entry.number}(${Object.keys(entry.data).join("/")})`).join(",")}`,
    );
  }
  for (const conflict of plan.conflicts) {
    parts.push(
      `! S${conflict.number} ${conflict.field}: kept "${conflict.stored}", TMDB "${conflict.incoming}"`,
    );
  }
  if (parts.length > 0) console.log(`${title} [${method}] ${parts.join("  ")}`);
}

async function forEachLimited<T>(
  items: T[],
  limit: number,
  run: (item: T) => Promise<void>,
) {
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const item = items[next++];
        await run(item);
      }
    },
  );
  await Promise.all(workers);
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    apply: false,
    linksOnly: false,
    active: false,
    includeUnsure: false,
    limit: null,
    title: null,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--links-only") args.linksOnly = true;
    else if (arg === "--active") args.active = true;
    else if (arg === "--include-unsure") args.includeUnsure = true;
    else if (arg === "--limit")
      args.limit = Number.parseInt(argv[++index] ?? "", 10) || null;
    else if (arg === "--title") args.title = argv[++index] ?? null;
  }
  if (args.apply && args.linksOnly) {
    throw new Error("--links-only never writes; drop --apply.");
  }
  return args;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
