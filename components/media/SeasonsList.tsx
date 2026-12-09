"use client";

import DoneAllRoundedIcon from "@mui/icons-material/DoneAllRounded";
import {
  Box,
  Button,
  Chip,
  IconButton,
  MenuItem,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import type { SxProps, Theme } from "@mui/material/styles";
import type { MediaStatus } from "@prisma/client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import {
  markSeasonsWatched,
  rateSeason,
  setSeasonStatus,
} from "@/app/media/season-actions";
import { StarRating } from "@/components/media/StarRating";
import { useToast } from "@/components/shared/Toasts";
import { formatCalendarDate } from "@/lib/date-labels";
import type { UserSeasonView } from "@/lib/db/season-tracking";
import type { SeasonView } from "@/lib/db/seasons";
import { criticSummary } from "@/lib/seasons";

/** Long-running shows list the latest few; the rest are one click away. */
const COLLAPSED_COUNT = 6;

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
};

/** The season statuses worth offering; the rest are show-level choices. */
const SEASON_STATUSES: { value: MediaStatus; label: string }[] = [
  { value: "UNTRACKED", label: "Not started" },
  { value: "IN_PROGRESS", label: "Watching" },
  { value: "COMPLETED", label: "Watched" },
  { value: "DROPPED", label: "Dropped" },
];

/**
 * A show's seasons on its detail page, in the same row style as its
 * re-releases: a "Season N" chip, the season's own name when it has one, the
 * episode count, and the premiere date. Seasons are edited on the edit page,
 * alongside re-releases.
 *
 * For a signed-in viewer (`tracking` given) each aired season also carries its
 * status, stars and a "watched through here" shortcut. Every change rolls up
 * into the show's own status and rating on the server, so the page refreshes
 * afterwards to pick that up.
 */
export function SeasonsList({
  mediaId,
  seasons,
  today,
  tracking,
}: {
  mediaId?: string;
  seasons: SeasonView[];
  /** UTC-midnight ISO date the page was rendered for, so SSR and client agree. */
  today: string;
  /** The viewer's season state, keyed by season id. Omit when signed out. */
  tracking?: Record<string, UserSeasonView>;
}) {
  const [expanded, setExpanded] = useState(false);
  // Newest first: the season you're most likely looking for is the latest.
  const ordered = [...seasons].sort((a, b) => b.number - a.number);
  const visible = expanded ? ordered : ordered.slice(0, COLLAPSED_COUNT);
  const hidden = ordered.length - visible.length;

  return (
    <Stack spacing={1}>
      {visible.map((season) => {
        const upcoming = season.airDate != null && season.airDate >= today;
        const dateLabel = season.airDate
          ? formatCalendarDate(season.airDate, DATE_OPTIONS)
          : null;
        const genericName = `season ${season.number}`;
        const name =
          season.title && season.title.trim().toLowerCase() !== genericName
            ? season.title
            : null;
        return (
          <Box key={season.id} sx={rowSx}>
            <Box sx={headerSx}>
              <Chip
                label={`Season ${season.number}`}
                size="small"
                sx={{ flexShrink: 0, fontWeight: 600 }}
              />
              {/* Name on its own line, details under it: the section sits in
                  a half-width column, where one line cut names to "Bo…". */}
              <Box sx={{ minWidth: 0 }}>
                {name ? (
                  <Typography noWrap sx={{ fontWeight: 600 }} title={name}>
                    {name}
                  </Typography>
                ) : null}
                <Typography
                  color="text.secondary"
                  sx={{ whiteSpace: "nowrap" }}
                  variant="body2"
                >
                  {season.episodeCount
                    ? `${season.episodeCount} episodes · `
                    : ""}
                  <Box
                    component="span"
                    sx={
                      upcoming
                        ? { color: "text.primary", fontWeight: 600 }
                        : undefined
                    }
                  >
                    {dateLabel
                      ? upcoming
                        ? `Premieres ${dateLabel}`
                        : dateLabel
                      : "Date unknown"}
                  </Box>
                  {criticSummary(season.criticScores)
                    ? ` · ${criticSummary(season.criticScores)}`
                    : ""}
                </Typography>
              </Box>
            </Box>
            {tracking && mediaId && !upcoming ? (
              <SeasonControls
                // Remount on a server change (a rollup, a bulk mark) so the
                // controls never show a stale optimistic value.
                key={`${tracking[season.id]?.status}-${tracking[season.id]?.rating}`}
                mediaId={mediaId}
                number={season.number}
                seasonId={season.id}
                state={tracking[season.id]}
              />
            ) : null}
          </Box>
        );
      })}
      {hidden > 0 || expanded ? (
        <Button
          onClick={() => setExpanded((value) => !value)}
          size="small"
          sx={{ alignSelf: "flex-start" }}
        >
          {expanded ? "Show fewer" : `Show all ${ordered.length} seasons`}
        </Button>
      ) : null}
    </Stack>
  );
}

function SeasonControls({
  mediaId,
  number,
  seasonId,
  state,
}: {
  mediaId: string;
  number: number;
  seasonId: string;
  state: UserSeasonView | undefined;
}) {
  const router = useRouter();
  const { showToast } = useToast();
  const [, startTransition] = useTransition();
  const [status, setStatus] = useState<MediaStatus>(
    state?.status ?? "UNTRACKED",
  );
  const shownStatus = SEASON_STATUSES.some((entry) => entry.value === status)
    ? status
    : "UNTRACKED";

  const changeStatus = (next: MediaStatus) => {
    const previous = status;
    setStatus(next);
    startTransition(async () => {
      try {
        await setSeasonStatus(mediaId, seasonId, next);
        router.refresh();
      } catch {
        setStatus(previous);
        showToast({ message: "Couldn't save that.", severity: "error" });
      }
    });
  };

  const watchedThrough = () => {
    startTransition(async () => {
      try {
        await markSeasonsWatched(mediaId, number);
        showToast({
          message:
            number === 1
              ? "Season 1 marked watched."
              : `Seasons 1–${number} marked watched.`,
          severity: "success",
        });
        router.refresh();
      } catch {
        showToast({ message: "Couldn't save that.", severity: "error" });
      }
    });
  };

  return (
    <Stack
      direction="row"
      sx={{ alignItems: "center", flexWrap: "wrap", gap: 1, pl: 0.5 }}
    >
      <TextField
        aria-label={`Season ${number} status`}
        onChange={(event) => changeStatus(event.target.value as MediaStatus)}
        select
        size="small"
        sx={{ minWidth: 130 }}
        value={shownStatus}
      >
        {SEASON_STATUSES.map((entry) => (
          <MenuItem key={entry.value} value={entry.value}>
            {entry.label}
          </MenuItem>
        ))}
      </TextField>
      <StarRating
        mediaId={mediaId}
        mediaType="TV_SHOW"
        personalRating={state?.rating ?? null}
        rateAction={async (formData) => {
          const result = await rateSeason(mediaId, seasonId, formData);
          setStatus(result.status);
          router.refresh();
          return {
            personalRating: result.rating,
            status: result.status,
            previousStatus: result.previousStatus,
            autoCompleted: result.autoCompleted,
          };
        }}
        restoreStatus={async (previous) => {
          await setSeasonStatus(mediaId, seasonId, previous);
          router.refresh();
        }}
        size="small"
        title={`Season ${number}`}
      />
      {number > 1 ? (
        <Tooltip title={`Mark seasons 1–${number} watched`}>
          <IconButton
            aria-label={`Mark seasons 1–${number} watched`}
            onClick={watchedThrough}
            size="small"
          >
            <DoneAllRoundedIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      ) : null}
    </Stack>
  );
}

const rowSx: SxProps<Theme> = {
  bgcolor: "surface.1",
  border: "1px solid",
  borderColor: "border.subtle",
  borderRadius: 2,
  display: "flex",
  flexDirection: "column",
  gap: 0.75,
  px: 1.5,
  py: 1,
};

const headerSx: SxProps<Theme> = {
  alignItems: "center",
  display: "flex",
  gap: 1,
};
