import { describe, expect, it } from "vitest";
import {
  parseStagedSeasons,
  planFormSeasonChanges,
  planSyncSeasonChanges,
  seasonLabel,
  seasonsFromTmdb,
  tmdbTvIdFromUrl,
  tvmazeIdFromUrl,
  type StoredSeason,
} from "./seasons";

function stored(
  number: number,
  overrides: Partial<StoredSeason> = {},
): StoredSeason {
  return {
    id: `s${number}`,
    number,
    title: `Season ${number}`,
    airDate: new Date(`202${number}-01-01T00:00:00.000Z`),
    episodeCount: 10,
    posterUrl: null,
    manuallyEdited: false,
    ...overrides,
  };
}

describe("planSyncSeasonChanges", () => {
  it("adds seasons it has not seen and never deletes missing ones", () => {
    const plan = planSyncSeasonChanges(
      [stored(1), stored(2)],
      [
        {
          number: 1,
          title: "Season 1",
          airDate: "2021-01-01T00:00:00.000Z",
          episodeCount: 10,
        },
        {
          number: 3,
          title: "Season 3",
          airDate: "2027-03-04T00:00:00.000Z",
          episodeCount: null,
        },
      ],
    );
    expect(plan.create).toEqual([
      expect.objectContaining({ number: 3, manuallyEdited: false }),
    ]);
    expect(plan.delete).toEqual([]);
    expect(plan.update).toEqual([]);
  });

  it("moves a premiere date on a season nobody edited", () => {
    const plan = planSyncSeasonChanges(
      [stored(3, { airDate: new Date("2027-03-04T00:00:00.000Z") })],
      [
        {
          number: 3,
          title: "Season 3",
          airDate: "2027-05-01T00:00:00.000Z",
          episodeCount: null,
        },
      ],
    );
    expect(plan.update).toEqual([
      {
        id: "s3",
        number: 3,
        data: { airDate: new Date("2027-05-01T00:00:00.000Z") },
      },
    ]);
  });

  it("only fills blanks on a hand-edited season and reports the rest", () => {
    const plan = planSyncSeasonChanges(
      [
        stored(2, {
          manuallyEdited: true,
          title: "The Return",
          episodeCount: null,
        }),
      ],
      [
        {
          number: 2,
          title: "Season 2",
          airDate: "2022-01-01T00:00:00.000Z",
          episodeCount: 8,
        },
      ],
    );
    expect(plan.update).toEqual([
      { id: "s2", number: 2, data: { episodeCount: 8 } },
    ]);
    expect(plan.conflicts).toEqual([
      { number: 2, field: "title", stored: "The Return", incoming: "Season 2" },
    ]);
  });

  it("never blanks a stored value when TMDB has nothing", () => {
    const plan = planSyncSeasonChanges(
      [stored(1)],
      [{ number: 1, title: null, airDate: null, episodeCount: null }],
    );
    expect(plan.update).toEqual([]);
  });
});

describe("planFormSeasonChanges", () => {
  it("writes changes and deletes only what was explicitly removed", () => {
    const plan = planFormSeasonChanges(
      [stored(1), stored(2), stored(4)],
      [
        {
          number: 1,
          title: "Season 1",
          airDate: "2021-01-01T00:00:00.000Z",
          episodeCount: 12,
        },
        {
          number: 3,
          title: null,
          airDate: "2027-03-04T00:00:00.000Z",
          episodeCount: null,
        },
      ],
      [2],
    );
    expect(plan.update).toEqual([
      { id: "s1", number: 1, data: { episodeCount: 12, manuallyEdited: true } },
    ]);
    expect(plan.create).toEqual([
      expect.objectContaining({ number: 3, manuallyEdited: true }),
    ]);
    expect(plan.delete).toEqual([{ id: "s2", number: 2 }]);
  });

  it("never deletes a season a stale form didn't know about", () => {
    // Season 5 was added after this form loaded; the form only edits season 1.
    const plan = planFormSeasonChanges(
      [stored(1), stored(5, { manuallyEdited: true })],
      [
        {
          number: 1,
          title: "Pilot season",
          airDate: "2021-01-01T00:00:00.000Z",
          episodeCount: 10,
        },
      ],
    );
    expect(plan.delete).toEqual([]);
    expect(plan.update).toEqual([
      {
        id: "s1",
        number: 1,
        data: { title: "Pilot season", manuallyEdited: true },
      },
    ]);
  });

  it("keeps a season that was removed and then re-added", () => {
    const plan = planFormSeasonChanges(
      [stored(2)],
      [
        {
          number: 2,
          title: "Season 2",
          airDate: "2022-01-01T00:00:00.000Z",
          episodeCount: 10,
        },
      ],
      [2],
    );
    expect(plan.delete).toEqual([]);
  });

  it("leaves an untouched season alone, poster included", () => {
    const plan = planFormSeasonChanges(
      [stored(1, { posterUrl: "https://image/p.jpg" })],
      [
        {
          number: 1,
          title: "Season 1",
          airDate: "2021-01-01T00:00:00.000Z",
          episodeCount: 10,
        },
      ],
    );
    expect(plan.update).toEqual([]);
    expect(plan.delete).toEqual([]);
  });
});

describe("parseStagedSeasons", () => {
  it("is undefined when the form does not manage seasons", () => {
    expect(parseStagedSeasons(null)).toBeUndefined();
    expect(parseStagedSeasons("not json")).toBeUndefined();
  });

  it("is an empty list when every season was removed", () => {
    expect(parseStagedSeasons("[]")).toEqual([]);
  });

  it("drops invalid numbers and keeps the last of a repeated one", () => {
    const parsed = parseStagedSeasons(
      JSON.stringify([
        { number: 0, title: "Specials" },
        {
          number: 2,
          title: "Old",
          airDate: "2022-01-01T00:00:00.000Z",
          episodeCount: "8",
        },
        { number: 2, title: " New ", airDate: "bad", episodeCount: -1 },
      ]),
    );
    expect(parsed).toEqual([
      { number: 2, title: "New", airDate: null, episodeCount: null },
    ]);
  });
});

describe("seasonsFromTmdb", () => {
  it("drops specials and maps the fields", () => {
    expect(
      seasonsFromTmdb(
        [
          {
            season_number: 0,
            name: "Specials",
            air_date: "2014-01-01",
            episode_count: 3,
          },
          {
            season_number: 2,
            name: "Season 2",
            air_date: "2015-10-12",
            episode_count: 10,
            poster_path: "/b.jpg",
          },
          {
            season_number: 1,
            name: "Season 1",
            air_date: null,
            episode_count: 0,
          },
        ],
        "https://img",
      ),
    ).toEqual([
      {
        number: 1,
        title: "Season 1",
        airDate: null,
        episodeCount: null,
        posterUrl: null,
      },
      {
        number: 2,
        title: "Season 2",
        airDate: "2015-10-12T00:00:00.000Z",
        episodeCount: 10,
        posterUrl: "https://img/b.jpg",
      },
    ]);
  });
});

describe("labels and ids", () => {
  it("uses a distinct season name only when it has one", () => {
    expect(seasonLabel({ number: 3, title: "Season 3" })).toBe("Season 3");
    expect(seasonLabel({ number: 3, title: null })).toBe("Season 3");
    expect(seasonLabel({ number: 2, title: "Book Two: Earth" })).toBe(
      "Book Two: Earth",
    );
  });

  it("reads TMDB and TVMaze ids from their URLs", () => {
    expect(tmdbTvIdFromUrl("https://www.themoviedb.org/tv/60622")).toBe(
      "60622",
    );
    expect(tmdbTvIdFromUrl("https://www.themoviedb.org/movie/1")).toBeNull();
    expect(tvmazeIdFromUrl("https://www.tvmaze.com/shows/1371/fargo")).toBe(
      "1371",
    );
  });
});
