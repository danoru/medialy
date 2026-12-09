import { describe, expect, it } from "vitest";
import {
  rollupSeries,
  finishedSeasonFor,
  newSeasonOut,
  seasonAverage,
  seasonsWatchedWithShow,
  type RollupSeason,
  type RollupSeries,
  type RollupUserSeason,
} from "./season-rollup";

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const TODAY = day("2026-12-08");

const SEASONS: RollupSeason[] = [
  { id: "s1", number: 1, airDate: day("2022-02-18"), episodeCount: 9 },
  { id: "s2", number: 2, airDate: day("2025-01-17"), episodeCount: 10 },
  { id: "s3", number: 3, airDate: day("2027-03-01"), episodeCount: null },
];

const SERIES: RollupSeries = {
  status: "UNTRACKED",
  personalRating: null,
  personalRatingManual: false,
  completedAt: null,
  completedAtUnsure: false,
};

const row = (
  seasonId: string,
  status: RollupUserSeason["status"],
  extra: Partial<RollupUserSeason> = {},
): RollupUserSeason => ({
  seasonId,
  status,
  rating: null,
  completedAt: null,
  ...extra,
});

describe("rollupSeries", () => {
  it("leaves a show with no season rows alone", () => {
    expect(
      rollupSeries(SEASONS, [], { ...SERIES, status: "COMPLETED" }, TODAY),
    ).toEqual({});
  });

  it("completes the show when every aired season is completed, ignoring unaired ones", () => {
    const patch = rollupSeries(
      SEASONS,
      [
        row("s1", "COMPLETED"),
        row("s2", "COMPLETED", { completedAt: day("2026-11-30") }),
      ],
      { ...SERIES, status: "WATCHLIST" },
      TODAY,
    );
    expect(patch).toEqual({
      status: "COMPLETED",
      completedAt: day("2026-11-30"),
    });
  });

  it("moves a not-started show to in progress when a season is started", () => {
    expect(
      rollupSeries(
        SEASONS,
        [row("s1", "COMPLETED")],
        { ...SERIES, status: "WATCHLIST" },
        TODAY,
      ),
    ).toEqual({ status: "IN_PROGRESS" });
  });

  it("demotes a completed show while a new season is in progress, keeping its date", () => {
    const patch = rollupSeries(
      SEASONS,
      [row("s1", "COMPLETED"), row("s2", "IN_PROGRESS")],
      { ...SERIES, status: "COMPLETED", completedAt: day("2023-01-01") },
      TODAY,
    );
    expect(patch).toEqual({ status: "IN_PROGRESS" });
  });

  it("keeps a completed show completed when an untouched season is merely unwatched", () => {
    expect(
      rollupSeries(
        SEASONS,
        [row("s1", "COMPLETED", { rating: 8 })],
        { ...SERIES, status: "COMPLETED", personalRating: 8 },
        TODAY,
      ),
    ).toEqual({});
  });

  it("never overrides dropped, paused or not interested on the show", () => {
    for (const status of ["DROPPED", "PAUSED", "NOT_INTERESTED"] as const) {
      const patch = rollupSeries(
        SEASONS,
        [row("s1", "COMPLETED"), row("s2", "COMPLETED")],
        { ...SERIES, status },
        TODAY,
      );
      expect(patch.status).toBeUndefined();
    }
  });

  it("counts a dropped season as started but not completed", () => {
    expect(
      rollupSeries(
        SEASONS,
        [row("s1", "COMPLETED"), row("s2", "DROPPED")],
        { ...SERIES, status: "BACKLOG" },
        TODAY,
      ).status,
    ).toBe("IN_PROGRESS");
  });

  it("only moves the completion date later, and clears 'not sure' when it does", () => {
    const rows = [
      row("s1", "COMPLETED", { completedAt: day("2022-03-01") }),
      row("s2", "COMPLETED", { completedAt: day("2025-02-01") }),
    ];
    expect(
      rollupSeries(
        SEASONS,
        rows,
        { ...SERIES, status: "COMPLETED", completedAt: day("2025-06-01") },
        TODAY,
      ),
    ).toEqual({});
    expect(
      rollupSeries(
        SEASONS,
        rows,
        { ...SERIES, status: "COMPLETED", completedAtUnsure: true },
        TODAY,
      ),
    ).toEqual({ completedAt: day("2025-02-01"), completedAtUnsure: false });
  });

  it("bulk-marking every season of a finished, rated, dated show writes nothing", () => {
    const patch = rollupSeries(
      SEASONS,
      [row("s1", "COMPLETED"), row("s2", "COMPLETED")],
      {
        status: "COMPLETED",
        personalRating: 9,
        personalRatingManual: true,
        completedAt: day("2025-03-01"),
        completedAtUnsure: false,
      },
      TODAY,
    );
    expect(patch).toEqual({});
  });

  it("rates the show from its seasons, weighted by episodes and rounded to a half star", () => {
    // (6×9 + 9×10) / 19 = 7.58 → 8
    const patch = rollupSeries(
      SEASONS,
      [
        row("s1", "COMPLETED", { rating: 6 }),
        row("s2", "COMPLETED", { rating: 9 }),
      ],
      { ...SERIES, status: "COMPLETED" },
      TODAY,
    );
    expect(patch.personalRating).toBe(8);
  });

  it("never replaces a rating set on the show", () => {
    const patch = rollupSeries(
      SEASONS,
      [row("s1", "COMPLETED", { rating: 2 })],
      {
        ...SERIES,
        status: "COMPLETED",
        personalRating: 9,
        personalRatingManual: true,
      },
      TODAY,
    );
    expect(patch.personalRating).toBeUndefined();
  });

  it("clears a season-derived rating when no season is rated any more", () => {
    expect(
      rollupSeries(
        SEASONS,
        [row("s1", "COMPLETED")],
        { ...SERIES, status: "COMPLETED", personalRating: 7 },
        TODAY,
      ),
    ).toEqual({ personalRating: null });
  });

  it("counts an undated season the user has started as aired", () => {
    const seasons = [
      { ...SEASONS[0] },
      { id: "sx", number: 2, airDate: null, episodeCount: null },
    ];
    expect(
      rollupSeries(
        seasons,
        [row("s1", "COMPLETED"), row("sx", "COMPLETED")],
        { ...SERIES, status: "IN_PROGRESS" },
        TODAY,
      ).status,
    ).toBe("COMPLETED");
  });
});

describe("seasonAverage", () => {
  it("weights by episode count, with weight 1 when unknown", () => {
    expect(
      seasonAverage(SEASONS, [
        row("s1", "COMPLETED", { rating: 4 }),
        row("s3", "COMPLETED", { rating: 10 }),
      ]),
    ).toBeCloseTo((4 * 9 + 10) / 10);
  });

  it("is null when nothing is rated", () => {
    expect(seasonAverage(SEASONS, [row("s1", "COMPLETED")])).toBeNull();
  });
});

describe("seasonsWatchedWithShow", () => {
  it("is empty unless the show is completed", () => {
    expect(
      seasonsWatchedWithShow(
        SEASONS,
        { status: "IN_PROGRESS", completedAt: null },
        TODAY,
      ),
    ).toEqual([]);
  });

  it("takes every aired season for an undated show", () => {
    expect(
      seasonsWatchedWithShow(
        SEASONS,
        { status: "COMPLETED", completedAt: null },
        TODAY,
      ).map((s) => s.number),
    ).toEqual([1, 2]);
  });

  it("leaves out seasons that aired after the show was finished", () => {
    expect(
      seasonsWatchedWithShow(
        SEASONS,
        { status: "COMPLETED", completedAt: day("2023-06-01") },
        TODAY,
      ).map((s) => s.number),
    ).toEqual([1]);
  });
});

describe("newSeasonOut", () => {
  const aired: RollupSeason[] = [
    { id: "s1", number: 1, airDate: day("2022-02-18"), episodeCount: 9 },
    { id: "s2", number: 2, airDate: day("2025-01-17"), episodeCount: 10 },
    { id: "s3", number: 3, airDate: day("2026-11-01"), episodeCount: 10 },
    { id: "s4", number: 4, airDate: day("2027-11-01"), episodeCount: null },
  ];

  it("is null unless the show is completed", () => {
    expect(
      newSeasonOut(
        aired,
        [],
        { status: "IN_PROGRESS", completedAt: day("2025-02-01") },
        TODAY,
      ),
    ).toBeNull();
  });

  it("flags the latest aired season you haven't completed", () => {
    expect(
      newSeasonOut(
        aired,
        [row("s1", "COMPLETED"), row("s2", "COMPLETED")],
        { status: "COMPLETED", completedAt: null },
        TODAY,
      ),
    ).toBe(3);
    expect(
      newSeasonOut(
        aired,
        [row("s3", "COMPLETED")],
        { status: "COMPLETED", completedAt: null },
        TODAY,
      ),
    ).toBeNull();
  });

  it("without season rows, compares against the day you finished", () => {
    expect(
      newSeasonOut(
        aired,
        [],
        { status: "COMPLETED", completedAt: day("2025-03-01") },
        TODAY,
      ),
    ).toBe(3);
    expect(
      newSeasonOut(
        aired,
        [],
        { status: "COMPLETED", completedAt: day("2026-11-20") },
        TODAY,
      ),
    ).toBeNull();
  });

  it("can't judge an undated show with no season rows", () => {
    expect(
      newSeasonOut(
        aired,
        [],
        { status: "COMPLETED", completedAt: null },
        TODAY,
      ),
    ).toBeNull();
  });

  it("ignores single-season shows and unaired seasons", () => {
    expect(
      newSeasonOut(
        aired.slice(0, 1),
        [],
        { status: "COMPLETED", completedAt: day("2020-01-01") },
        TODAY,
      ),
    ).toBeNull();
  });
});

describe("finishedSeasonFor", () => {
  const at = (iso: string) => new Date(iso);
  const today = day("2026-12-08");

  it("names the season completed in the same write as the show's change", () => {
    expect(
      finishedSeasonFor(at("2026-12-08T10:00:01Z"), [
        {
          number: 1,
          updatedAt: at("2025-01-01T00:00:00Z"),
          completedAt: day("2025-01-01"),
        },
        {
          number: 2,
          updatedAt: at("2026-12-08T10:00:00Z"),
          completedAt: today,
        },
      ]),
    ).toBe(2);
  });

  it("allows for a local evening that is already tomorrow in UTC", () => {
    expect(
      finishedSeasonFor(at("2026-12-09T03:00:00Z"), [
        {
          number: 3,
          updatedAt: at("2026-12-09T03:00:00Z"),
          completedAt: today,
        },
      ]),
    ).toBe(3);
  });

  it("ignores undated rows: seasons recorded with the show and bulk marks", () => {
    const now = at("2026-12-08T10:00:00Z");
    expect(
      finishedSeasonFor(now, [
        { number: 1, updatedAt: now, completedAt: null },
        { number: 3, updatedAt: now, completedAt: null },
      ]),
    ).toBeNull();
  });

  it("ignores re-rating a season finished long ago", () => {
    const now = at("2026-12-08T10:00:00Z");
    expect(
      finishedSeasonFor(now, [
        { number: 2, updatedAt: now, completedAt: day("2025-03-01") },
      ]),
    ).toBeNull();
  });

  it("is null when the show changed for another reason", () => {
    expect(
      finishedSeasonFor(at("2026-12-08T10:00:00Z"), [
        {
          number: 2,
          updatedAt: at("2026-11-01T00:00:00Z"),
          completedAt: day("2026-11-01"),
        },
      ]),
    ).toBeNull();
  });
});
