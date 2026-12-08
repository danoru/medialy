"use client";

import { Box, Button, Chip, Stack, Typography } from "@mui/material";
import type { SxProps, Theme } from "@mui/material/styles";
import { useState } from "react";
import { formatCalendarDate } from "@/lib/date-labels";
import type { SeasonView } from "@/lib/db/seasons";

/** Long-running shows list the latest few; the rest are one click away. */
const COLLAPSED_COUNT = 6;

const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  day: "numeric",
  month: "short",
  year: "numeric",
};

/**
 * A show's seasons on its detail page, in the same row style as its
 * re-releases: a "Season N" chip, the season's own name when it has one, the
 * episode count, and the premiere date. Read-only — seasons are edited on the
 * edit page, alongside re-releases.
 */
export function SeasonsList({
  seasons,
  today,
}: {
  seasons: SeasonView[];
  /** UTC-midnight ISO date the page was rendered for, so SSR and client agree. */
  today: string;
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
                {season.episodeCount ? `${season.episodeCount} episodes · ` : ""}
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
              </Typography>
            </Box>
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

const rowSx: SxProps<Theme> = {
  alignItems: "center",
  bgcolor: "surface.1",
  border: "1px solid",
  borderColor: "border.subtle",
  borderRadius: 2,
  display: "flex",
  gap: 1,
  px: 1.5,
  py: 1,
};
