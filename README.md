<div align="center">

# Medialy

### Movies, TV and games, ranked by your taste

Track everything you watch and play, rank it head-to-head, and get recommendations that explain themselves: "because you rated _Cure_ 9/10" instead of a black-box score.

[![Live Demo](https://img.shields.io/badge/Live_Demo-medialyrecs.vercel.app-F4A98C?style=for-the-badge&logo=vercel&logoColor=white)](https://medialyrecs.vercel.app)

Browse the catalog without an account, or sign in with Google to rate, rank and get your own recommendations.

![Next.js](https://img.shields.io/badge/Next.js_16-000000?style=flat&logo=nextdotjs&logoColor=white)
![React](https://img.shields.io/badge/React_19-20232A?style=flat&logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)
![MUI](https://img.shields.io/badge/MUI_9-007FFF?style=flat&logo=mui&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma_6-2D3748?style=flat&logo=prisma&logoColor=white)
![PostgreSQL](<https://img.shields.io/badge/Postgres_(Neon)-4169E1?style=flat&logo=postgresql&logoColor=white>)
![Auth.js](https://img.shields.io/badge/Auth.js_v5-000000?style=flat)
![Vitest](https://img.shields.io/badge/Vitest-6E9F18?style=flat&logo=vitest&logoColor=white)
![Vercel](https://img.shields.io/badge/Vercel-000000?style=flat&logo=vercel&logoColor=white)

<img src="docs/screenshots/dashboard.png" alt="Medialy dashboard: Tonight's pick with its Match score and reason, and the Medialy Top 10" width="100%" />

</div>

---

## ✨ What it does

|     | Feature                         | Details                                                                                                                                                         |
| --- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🎯  | **Explainable recommendations** | An eleven-signal taste engine scores every unseen title and names its reason: a title you loved, a director you rate highly, a friend whose taste matches yours |
| ⚔️  | **Head-to-head ranking**        | Pick the better of two titles; an Elo model with decaying K-factor turns those votes into a personal ranking that blends with your star ratings                 |
| 📚  | **One library, three media**    | Movies, TV and video games share one catalog, with filters by genre, tag, status and score, and inline rating                                                   |
| 🏛️  | **Canon & Discover**            | A pooled Medialy score ranks the all-time best per medium, and Discover splits the catalog into genre "worlds" ordered best-first                               |
| 👥  | **Friends & taste twins**       | Follow people to see their ratings; compatibility is computed from shared ratings, and strangers with similar taste ("twins") feed recommendations too          |
| 📅  | **Release radar**               | Upcoming and just-released titles on a calendar, staged from TMDB and IGDB into a review queue before they reach the catalog                                    |
| 🧾  | **Critic consensus**            | Metacritic, OpenCritic and Rotten Tomatoes scores, weighted by source trust; Metacritic and OpenCritic come from Wikidata, so no API key is needed              |
| 🔁  | **Import & export**             | Letterboxd CSV import, plus JSON / CSV / Excel export of your whole library                                                                                     |
| 🛡️  | **Data health**                 | Admin pages for missing or suspect metadata, and a review queue where automated fixes wait as before/after diffs instead of overwriting anything                |

## 📸 Screenshots

|                                                   Head-to-head ranking                                                   |                                              Profile                                              |
| :----------------------------------------------------------------------------------------------------------------------: | :-----------------------------------------------------------------------------------------------: |
|             <img src="docs/screenshots/compare.png" alt="Compare: pick the better of two similar titles" />              |  <img src="docs/screenshots/profile.png" alt="Profile: stats, favorites, and recent activity" />  |
|                                                       **Insights**                                                       |                                             **Canon**                                             |
| <img src="docs/screenshots/insights.png" alt="Insights: genre performance, taste fingerprint, and score distribution" /> |    <img src="docs/screenshots/canon.png" alt="Canon: top films ranked by the Medialy score" />    |
|                                                       **Discover**                                                       |                                          **Title page**                                           |
|               <img src="docs/screenshots/discover.png" alt="Discover: genre worlds ordered best-first" />                | <img src="docs/screenshots/media-detail.png" alt="Title page with the Medialy score breakdown" /> |

## 🧠 How recommendations work

Every signal answers one question, "how much will this viewer like the candidate?", as a value on 0–100 centered on 50, plus a 0–1 **reliability** for how much evidence backs it. An unknown signal (no evidence) is different from a neutral one: it moves nothing and adds no confidence.

```
score      = 50 + Σ weightᵢ × reliabilityᵢ × (valueᵢ − 50)
confidence = Σ weightᵢ × reliabilityᵢ / Σ weightᵢ
```

| Signal                                              |     Weight | What it measures                                                                              |
| --------------------------------------------------- | ---------: | --------------------------------------------------------------------------------------------- |
| Similarity                                          |       0.25 | Your ratings of the 40 most similar titles (director, subgenre, genre, theme, era, cast)      |
| Contributor / subgenre / genre / theme / era / cast | 0.24 total | Signed, per-medium taste profiles: a disliked director pulls a score down                     |
| Eras you watch                                      |       0.05 | Which periods you actually track, against the catalog's spread                                |
| Friends                                             |       0.22 | Followed users' ratings, centered on each friend's own baseline and trust-weighted by overlap |
| Taste twins                                         |       0.10 | Non-followed users with 15+ shared ratings, scored the same way                               |
| Critics                                             |       0.28 | External consensus, relative to the title's era                                               |

A few decisions that matter more than the weights:

- **Tiering.** Your own history leads; friends fade as personal evidence grows, and critics fade as both do. A brand-new account is ranked by critics alone, so the first page is never empty.
- **Ratings are relative.** Each rating is read against your usual score in that medium, so a 7 is a disappointment from someone who usually gives 9s and praise from someone who gives 5s.
- **Calibrated Match.** The raw score passes through a logistic curve fitted on held-out ratings, so "Match 80%" means an estimated 80% chance you rate the title above your own average.
- **Variety.** Short recommendation rows use maximal marginal relevance, so five picks are not five films by one director, and one slot is reserved for a strong title outside your usual genres or eras.
- **Measured, not assumed.** `npm run recommendations:evaluate` runs a five-fold, per-medium holdout. In the September 2026 run, the engine ordered liked/disliked pairs correctly about **87%** of the time, against 60–76% for the previous engine.

The full write-up of every signal, constant and evaluation run lives in [`lib/scoring/README.md`](lib/scoring/README.md).

## 🏗️ Architecture

Server components read Postgres through Prisma and render most pages on the server; server actions handle writes. Catalog-wide reads go through one cached fetch, because the database's network egress is the scarcest resource in the system.

```mermaid
flowchart LR
  subgraph Browser["🖥️ Browser"]
    UI["React 19 client components<br/>MUI 9 · dark theme"]
  end

  subgraph Vercel["▲ Next.js 16 App Router · Vercel"]
    RSC["Server components"]
    SA["Server actions<br/>ratings · comparisons · edits"]
    API["Route handlers<br/>auth · import · export"]
    SCORE["lib/scoring<br/>pure TS, unit-tested"]
    CACHE["Shared catalog cache"]
  end

  DB[("PostgreSQL · Neon<br/>via Prisma")]
  AUTH["Google OAuth<br/>Auth.js v5"]

  subgraph Scripts["🛠️ Local scripts"]
    JOBS["Backfills · candidate fetch<br/>rating enrichment · evaluation"]
  end

  EXT["TMDB · IGDB · RAWG · Wikidata"]

  UI --> RSC
  UI --> SA
  UI --> API
  RSC --> SCORE
  SA --> SCORE
  RSC --> CACHE --> DB
  SA --> DB
  API --> DB
  API --- AUTH
  SA -->|"Add media search"| EXT
  JOBS --> EXT
  JOBS -->|"fill blanks only"| DB
```

The scoring code in `lib/scoring` has no React, Next or Prisma imports, so the ranking math is tested directly in Node, and every tunable constant lives in one `config.ts`.

<details>
<summary><b>📁 Project structure</b></summary>

```
app/
├── dashboard/       # Tonight's pick, Top 10, release radar
├── library/         # Filterable catalog with inline ratings
├── compare/         # Head-to-head ranking
├── canon/           # All-time best per medium
├── discover/        # Genre "worlds", best-first
├── people/          # Directors, creators, cast
├── friends/  u/     # Following, compatibility, public profiles
├── upcoming/        # Release calendar and candidate review queue
├── insights/        # Taste breakdowns
├── data-health/     # Metadata gaps, algorithm comparison
├── admin/           # Edit-suggestion review
└── api/             # Auth, import, export
lib/
├── scoring/         # Elo, personal score, consensus, recommendation engine, calibration
├── social/          # Follows, feed, overlap
├── metadata/        # TMDB / IGDB / RAWG providers
└── db/              # Query helpers and the cached catalog fetch
prisma/              # Schema and migrations (24 models)
scripts/             # Backfills, enrichment, evaluation
```

</details>

## 🗃️ Data model

The catalog is shared; everything personal hangs off `UserMedia`, one row per user and title.

```mermaid
erDiagram
  User      ||--o{ UserMedia           : tracks
  MediaItem ||--o{ UserMedia           : "tracked as"
  User      ||--o{ PairwiseComparison  : votes
  MediaItem ||--o{ PairwiseComparison  : "wins / loses"
  User      ||--o{ UserFollow          : follows
  MediaItem ||--o{ ExternalRating      : "scored by"
  MediaItem ||--o{ MediaGenre          : has
  MediaItem ||--o{ MediaTag            : has
  MediaItem ||--o{ MediaCredit         : credits
  Contributor ||--o{ MediaCredit       : "credited in"
  MediaItem ||--o{ MediaEditSuggestion : "pending edits"
  User      ||--o{ CustomList          : curates
  CustomList ||--o{ ListItem           : contains

  MediaItem {
    string id PK
    string title
    enum mediaType
    date releaseDate
  }
  UserMedia {
    string userId FK
    string mediaId FK
    enum status
    float personalRating
    float pairwiseScore
    date completedAt
  }
  PairwiseComparison {
    string userId FK
    string winnerId FK
    string loserId FK
  }
  ExternalRating {
    string mediaId FK
    enum source
    float score
  }
  MediaEditSuggestion {
    string mediaId FK
    string userId FK
    enum status
  }
```

## 🛡️ Data safety

Automated work never overwrites data a person entered. Backfills, imports and enrichment scripts fill blank fields only. When a source disagrees with a value that is already set, the script files a `MediaEditSuggestion` with a before/after diff for an admin to accept or reject. The two commands that are destructive by design run as dry runs by default or require a typed confirmation phrase. Details are in [docs/operations.md](docs/operations.md#data-safety).

## 🧰 Tech stack

| Layer     | Choice                           | Why                                                                                        |
| --------- | -------------------------------- | ------------------------------------------------------------------------------------------ |
| Framework | Next.js 16 (App Router)          | Server components keep catalog queries off the client; server actions for writes           |
| UI        | MUI 9 + Emotion                  | Accessible dialogs, menus and tooltips, with one theme for the dark design                 |
| Database  | PostgreSQL on Neon, via Prisma 6 | Relational data with many joins (credits, tags, comparisons); typed queries and migrations |
| Auth      | Auth.js v5 with Google           | OAuth sign-in with the Prisma adapter; a dev-only credentials login for local testing      |
| Metadata  | TMDB, IGDB, RAWG, Wikidata       | Free sources for posters, credits, release dates and critic scores                         |
| Testing   | Vitest (37 test files)           | Fast unit tests for scoring, imports, status rules and text normalization                  |
| Hosting   | Vercel                           | Migrations run on deploy through `pnpm vercel-build`                                       |

## 🚀 Local development

```bash
# Prerequisites: Node 20+, pnpm, a PostgreSQL database
pnpm install
cp .env.example .env   # DATABASE_URL, DIRECT_URL and AUTH_SECRET are required
pnpm db:setup          # migrate and seed
pnpm dev               # http://localhost:3001

pnpm test              # Vitest
pnpm lint              # ESLint
pnpm typecheck         # tsc --noEmit
```

Google OAuth keys are optional locally: outside production, the sign-in page offers a dev-only login that attaches to the seeded user. TMDB, Twitch (IGDB) and RAWG keys are optional and only power search and backfills for their media type. Database import, deployment, backfill and enrichment commands are documented in [docs/operations.md](docs/operations.md).

## ⚖️ Trade-offs

**Egress over freshness.** The database runs on Neon's free tier, whose monthly network egress budget once ran out and took the site down. Catalog reads now go through one shared cache and lean column projections instead of full scans, so a newly added title can take a short while to appear on catalog-wide pages.

**Heuristic engine over a trained model.** The recommender is hand-weighted signals plus a fitted calibration curve, not collaborative filtering or embeddings. With a few thousand ratings from a handful of users, a trained model would overfit; the heuristic engine is explainable, and every reason it shows is the signal that actually moved the score.

**Critics still win on some histories.** For the two largest rating histories, critic consensus alone ranks held-out titles about as well as the engine, because those viewers mostly agree with critics. The engine's advantage is largest where a viewer's taste departs from consensus, and that is the case it is built for.

**Scripts run locally, not on a cron.** Backfills and candidate fetches are run by hand. That keeps production free of background jobs and API keys it does not need, at the cost of the catalog only growing when someone runs them.

## 🔭 What I'd do differently

- **Enrich metadata at import time.** Letterboxd imports arrived without genres or credits, leaving hundreds of titles invisible to the similarity signal until a separate backfill ran.
- **Build the evaluation harness first.** The first engine shipped before there was a holdout to measure it against; the rewrite only became trustworthy once there was one.
- **Add end-to-end tests.** Unit tests cover the scoring math well, but flows like import and head-to-head ranking are still checked by hand.
