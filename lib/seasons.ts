/**
 * TV seasons as catalog data (phase 1 of docs/tv-seasons-plan.md).
 *
 * A `MediaSeason` is a public fact about a show, like a re-release is about a
 * game. Seasons are always matched by `number`: they are never deleted and
 * recreated, so the per-user season state that arrives in phase 2 can point at
 * them safely.
 *
 * Two writers reconcile against the stored rows, with different authority:
 *
 *   - The edit form (`planFormSeasonChanges`) is a person. It submits only the
 *     seasons they added or changed, plus the numbers they removed — never the
 *     whole list — so a form or suggestion that went stale can't delete a
 *     season added since, or undo a date the sync moved. What it touches
 *     becomes `manuallyEdited`.
 *   - The TMDB sync (`planSyncSeasonChanges`) is a bot. It adds new seasons and
 *     keeps its own rows current, but on a hand-edited season it only fills
 *     blanks and reports the disagreement. It never removes a season.
 *
 * Everything here is pure, so both plans are unit-tested without a database.
 */

/** One season as a writer proposes it. */
export type SeasonInput = {
  number: number;
  title: string | null;
  /** ISO timestamp at UTC midnight, or null when no premiere is known. */
  airDate: string | null;
  episodeCount: number | null;
  posterUrl?: string | null;
};

/** The stored fields a reconcile compares against. */
export type StoredSeason = {
  id: string;
  number: number;
  title: string | null;
  airDate: Date | null;
  episodeCount: number | null;
  posterUrl: string | null;
  manuallyEdited: boolean;
};

export type SeasonWriteData = {
  title: string | null;
  airDate: Date | null;
  episodeCount: number | null;
  posterUrl: string | null;
};

export type SeasonPlan = {
  create: Array<SeasonWriteData & { number: number; manuallyEdited: boolean }>;
  update: Array<{
    id: string;
    number: number;
    data: Partial<SeasonWriteData> & { manuallyEdited?: boolean };
  }>;
  delete: Array<{ id: string; number: number }>;
  /** Sync only: hand-edited fields where TMDB now says something else. */
  conflicts: Array<{
    number: number;
    field: keyof SeasonWriteData;
    stored: string;
    incoming: string;
  }>;
};

const EDITABLE_FIELDS = ["title", "airDate", "episodeCount"] as const;
const SYNC_FIELDS = ["title", "airDate", "episodeCount", "posterUrl"] as const;

function emptyPlan(): SeasonPlan {
  return { create: [], update: [], delete: [], conflicts: [] };
}

function toWriteData(input: SeasonInput): SeasonWriteData {
  return {
    title: input.title?.trim() || null,
    airDate: input.airDate ? new Date(input.airDate) : null,
    episodeCount: input.episodeCount ?? null,
    posterUrl: input.posterUrl ?? null,
  };
}

function fieldKey(value: Date | string | number | null | undefined): string {
  if (value == null) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

/** Last entry wins for a repeated number, so the plan never writes one twice. */
function byNumber(inputs: SeasonInput[]): Map<number, SeasonInput> {
  const map = new Map<number, SeasonInput>();
  for (const input of inputs) {
    if (isValidSeasonNumber(input.number)) map.set(input.number, input);
  }
  return map;
}

export function isValidSeasonNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 500
  );
}

/**
 * The edit form's changes: added or edited seasons are written and become
 * `manuallyEdited` (so the sync stops overwriting them); only seasons named in
 * `removals` are deleted. A season the form didn't mention is left alone.
 * Posters are not editable in the form, so a stored poster is kept.
 */
export function planFormSeasonChanges(
  stored: StoredSeason[],
  changes: SeasonInput[],
  removals: number[] = [],
): SeasonPlan {
  const plan = emptyPlan();
  const incoming = byNumber(changes);
  const storedByNumber = new Map(
    stored.map((season) => [season.number, season]),
  );

  for (const [number, input] of incoming) {
    const data = toWriteData(input);
    const existing = storedByNumber.get(number);
    if (!existing) {
      plan.create.push({ number, ...data, manuallyEdited: true });
      continue;
    }
    const changed: Partial<SeasonWriteData> = {};
    for (const field of EDITABLE_FIELDS) {
      if (fieldKey(existing[field]) !== fieldKey(data[field])) {
        Object.assign(changed, { [field]: data[field] });
      }
    }
    if (Object.keys(changed).length > 0) {
      plan.update.push({
        id: existing.id,
        number,
        data: { ...changed, manuallyEdited: true },
      });
    }
  }

  const removed = new Set(removals);
  for (const season of stored) {
    if (removed.has(season.number) && !incoming.has(season.number)) {
      plan.delete.push({ id: season.id, number: season.number });
    }
  }
  return plan;
}

/** Season numbers the form removed, from its hidden `seasonRemovalsJson`. */
export function parseSeasonRemovals(raw: FormDataEntryValue | null): number[] {
  if (raw == null) return [];
  try {
    const parsed: unknown = JSON.parse(String(raw));
    return Array.isArray(parsed)
      ? [...new Set(parsed.filter(isValidSeasonNumber))]
      : [];
  } catch {
    return [];
  }
}

/**
 * The TMDB sync: add seasons TMDB knows about, keep un-edited rows current
 * (premiere dates move), and on hand-edited rows fill blanks only, reporting
 * every disagreement instead of writing it. Seasons TMDB no longer lists are
 * left alone.
 */
export function planSyncSeasonChanges(
  stored: StoredSeason[],
  fetched: SeasonInput[],
): SeasonPlan {
  const plan = emptyPlan();
  const storedByNumber = new Map(
    stored.map((season) => [season.number, season]),
  );

  for (const [number, input] of byNumber(fetched)) {
    const data = toWriteData(input);
    const existing = storedByNumber.get(number);
    if (!existing) {
      plan.create.push({ number, ...data, manuallyEdited: false });
      continue;
    }

    const changed: Partial<SeasonWriteData> = {};
    for (const field of SYNC_FIELDS) {
      const storedValue = existing[field];
      const incomingValue = data[field];
      if (incomingValue == null) continue; // TMDB has nothing to add
      if (fieldKey(storedValue) === fieldKey(incomingValue)) continue;
      if (storedValue == null || !existing.manuallyEdited) {
        Object.assign(changed, { [field]: incomingValue });
      } else {
        plan.conflicts.push({
          number,
          field,
          stored: fieldKey(storedValue),
          incoming: fieldKey(incomingValue),
        });
      }
    }
    if (Object.keys(changed).length > 0) {
      plan.update.push({ id: existing.id, number, data: changed });
    }
  }
  return plan;
}

export function planIsEmpty(plan: SeasonPlan): boolean {
  return (
    plan.create.length === 0 &&
    plan.update.length === 0 &&
    plan.delete.length === 0
  );
}

/** "Season 3", or the season's own name when it has a distinct one. */
export function seasonLabel(season: { number: number; title: string | null }) {
  const generic = `Season ${season.number}`;
  const title = season.title?.trim();
  return !title || title.toLowerCase() === generic.toLowerCase()
    ? generic
    : title;
}

/** The show's TMDB id from a `https://www.themoviedb.org/tv/{id}` URL. */
export function tmdbTvIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /themoviedb\.org\/tv\/(\d+)/i.exec(url);
  return match ? match[1] : null;
}

/** The show's TVMaze id from a `https://www.tvmaze.com/shows/{id}/...` URL. */
export function tvmazeIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /tvmaze\.com\/shows\/(\d+)/i.exec(url);
  return match ? match[1] : null;
}

/**
 * TMDB's `seasons` array → season inputs. Season 0 ("Specials") is dropped,
 * and so is anything without a usable number.
 */
export function seasonsFromTmdb(
  raw: unknown,
  imageBase: string,
): SeasonInput[] {
  if (!Array.isArray(raw)) return [];
  const seasons: SeasonInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const number = record.season_number;
    if (!isValidSeasonNumber(number)) continue;
    const airDate =
      typeof record.air_date === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(record.air_date)
        ? `${record.air_date}T00:00:00.000Z`
        : null;
    const poster =
      typeof record.poster_path === "string" && record.poster_path
        ? `${imageBase}${record.poster_path}`
        : null;
    seasons.push({
      number,
      title:
        typeof record.name === "string" ? record.name.trim() || null : null,
      airDate,
      episodeCount:
        typeof record.episode_count === "number" && record.episode_count > 0
          ? record.episode_count
          : null,
      posterUrl: poster,
    });
  }
  return seasons.sort((a, b) => a.number - b.number);
}

/**
 * The seasons the edit form added or changed, from its hidden `seasonsJson`
 * field. `undefined` when the field is absent: that caller doesn't manage
 * seasons at all.
 */
export function parseStagedSeasons(
  raw: FormDataEntryValue | null,
): SeasonInput[] | undefined {
  if (raw == null) return undefined;
  const text = String(raw).trim();
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;

  const seasons: SeasonInput[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (!isValidSeasonNumber(record.number)) continue;
    let airDate: string | null = null;
    if (typeof record.airDate === "string" && record.airDate) {
      const date = new Date(record.airDate);
      if (!Number.isNaN(date.getTime())) airDate = date.toISOString();
    }
    const episodes = Number(record.episodeCount);
    seasons.push({
      number: record.number,
      title:
        typeof record.title === "string" && record.title.trim()
          ? record.title.trim()
          : null,
      airDate,
      episodeCount:
        Number.isInteger(episodes) && episodes > 0 && episodes < 10000
          ? episodes
          : null,
    });
  }
  return [...byNumber(seasons).values()].sort((a, b) => a.number - b.number);
}
