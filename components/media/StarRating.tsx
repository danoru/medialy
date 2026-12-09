"use client";

import { Box, Typography } from "@mui/material";
import type { MediaStatus, MediaType } from "@prisma/client";
import {
  useState,
  useTransition,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import { setMediaStatus, type RateResult } from "@/app/media/actions";
import { useToast } from "@/components/shared/Toasts";
import { statusLabel } from "@/lib/status-labels";

type RateAction = (formData: FormData) => Promise<RateResult>;

/**
 * The single rating control for the whole app — Library rows, the detail page,
 * and the watchlist.
 *
 * Stored ratings are a 0–10 float; the UI is 5 half-stars, so the value is
 * halved on the way in and doubled on the way out. Tapping a star saves
 * immediately (optimistically) — there is no batch "save" step.
 *
 * Rating something you hadn't started also marks it watched (server-side, see
 * `statusAfterRating`). That's reported in the toast with an Undo, so the status
 * change is never silent.
 *
 * Touch-target note: half-star precision means each half is ~20px wide, under
 * the 44px guideline. This is the standard Letterboxd/IMDb tradeoff; we
 * compensate with a >=44px-tall row and a numeric readout so the value is always
 * confirmable.
 *
 * Built by hand rather than with MUI's `Rating`: at half-star precision that
 * renders ten radio inputs, ten labels and their icons per control, and the
 * Library shows fifty at once — about 1,600 elements of server-rendered HTML
 * for stars alone. This is one focusable slider: the stars are a CSS mask, the
 * fill is a width, and hover, click and the arrow keys behave as `Rating` did
 * (clicking your current rating clears it).
 */
export function StarRating({
  mediaId,
  mediaType,
  personalRating,
  rateAction,
  onSaved,
  readOnly = false,
  restoreStatus,
  size = "medium",
  title,
}: {
  mediaId: string;
  mediaType?: MediaType | null;
  personalRating: number | null;
  rateAction: RateAction;
  /** Runs after a rating saves, for pages whose other parts depend on it. */
  onSaved?: () => void;
  /** Signed-out viewers see the stars but can't tap them — the write would
   *  fail server-side, so don't pretend it's interactive. */
  readOnly?: boolean;
  /** What Undo calls after a rating marked the item watched. Defaults to the
   *  title's own status; a season passes its own. */
  restoreStatus?: (status: MediaStatus) => Promise<unknown>;
  size?: "medium" | "small";
  title: string;
}) {
  const { showToast } = useToast();
  const [, startTransition] = useTransition();
  // Optimistic local value so the stars respond instantly on tap.
  const [rating, setRating] = useState<number | null>(
    personalRating == null ? null : personalRating / 2,
  );

  const handleChange = (value: number | null) => {
    const previous = rating;
    setRating(value);

    startTransition(async () => {
      const formData = new FormData();
      formData.set("personalRating", value == null ? "" : String(value * 2));

      try {
        const result = await rateAction(formData);
        // The server can answer with a different rating than the one tapped:
        // clearing a show's stars falls back to its season average.
        setRating(
          result.personalRating == null ? null : result.personalRating / 2,
        );
        showToast(
          toastForResult(
            result,
            mediaType,
            restoreStatus ?? ((status) => setMediaStatus(mediaId, status)),
          ),
        );
        onSaved?.();
      } catch {
        setRating(previous); // roll back the optimistic update
        showToast({ message: "Couldn't save that rating.", severity: "error" });
      }
    });
  };

  const [hover, setHover] = useState<number | null>(null);
  const shown = hover ?? rating;
  const scoreLabel = rating == null ? "–" : `${rating * 2}/10`;

  const valueAt = (event: MouseEvent<HTMLElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return starsAtFraction((event.clientX - rect.left) / rect.width);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const next = ratingAfterKey(event.key, rating);
    if (next === undefined) return;
    event.preventDefault();
    if (next !== rating) handleChange(next);
  };

  const fontSize = size === "small" ? { xs: 32, md: 26 } : { xs: 40, md: 32 };
  const valueText = rating == null ? "Not rated" : `${rating} stars`;

  return (
    <Box
      sx={{
        alignItems: "center",
        display: "flex",
        gap: 1,
        // Keep the row itself a comfortable target even though each half-star
        // is narrower than 44px.
        minHeight: 44,
      }}
    >
      <Box
        {...(readOnly
          ? {
              role: "img",
              "aria-label": `${valueText} for ${title}`,
            }
          : {
              role: "slider",
              tabIndex: 0,
              "aria-label": `Rate ${title}`,
              "aria-valuemin": 0,
              "aria-valuemax": MAX_STARS,
              "aria-valuenow": rating ?? 0,
              "aria-valuetext": valueText,
              onKeyDown: handleKeyDown,
              onPointerMove: (event: PointerEvent<HTMLElement>) => {
                if (event.pointerType === "mouse") setHover(valueAt(event));
              },
              onPointerLeave: () => setHover(null),
              onClick: (event: MouseEvent<HTMLElement>) => {
                const value = valueAt(event);
                setHover(null);
                handleChange(value === rating ? null : value);
              },
            })}
        sx={[
          starTrackSx,
          { fontSize, cursor: readOnly ? "default" : "pointer" },
        ]}
      >
        <Box component="span" sx={starLayerSx(EMPTY_STAR_COLOR)} />
        <Box
          component="span"
          sx={starLayerSx(FILLED_STAR_COLOR)}
          // Inline, so each value doesn't mint its own style rule.
          style={{ width: `${((shown ?? 0) / MAX_STARS) * 100}%` }}
        />
      </Box>
      <Typography
        sx={{
          color: rating == null ? "text.secondary" : "text.primary",
          fontVariantNumeric: "tabular-nums",
          fontWeight: 700,
          minWidth: 48,
        }}
      >
        {scoreLabel}
      </Typography>
    </Box>
  );
}

const MAX_STARS = 5;

/** The half-star under a point `fraction` of the way across: 0.5 to 5. */
export function starsAtFraction(fraction: number): number {
  const stars = fraction * MAX_STARS;
  return Math.min(MAX_STARS, Math.max(0.5, Math.ceil(stars * 2) / 2));
}

/**
 * The rating a key press moves to, in stars; null clears it, and undefined
 * means the key isn't one the control handles. Arrow keys step half a star
 * (stepping below half a star clears), Home and End jump to the ends.
 */
export function ratingAfterKey(
  key: string,
  rating: number | null,
): number | null | undefined {
  const current = rating ?? 0;
  switch (key) {
    case "ArrowRight":
    case "ArrowUp":
      return Math.min(MAX_STARS, current + 0.5);
    case "ArrowLeft":
    case "ArrowDown":
      return current - 0.5 < 0.5 ? null : current - 0.5;
    case "Home":
      return 0.5;
    case "End":
      return MAX_STARS;
    case "Delete":
    case "Backspace":
      return null;
    default:
      return undefined;
  }
}
const FILLED_STAR_COLOR = "#F59E0B";
const EMPTY_STAR_COLOR = "rgba(216,230,255,0.22)";

/** MUI's StarRounded glyph, as a mask tile one star wide. */
const STAR_MASK = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="m12 17.27 4.15 2.51c.76.46 1.69-.22 1.49-1.08l-1.1-4.72 3.67-3.18c.67-.58.31-1.68-.57-1.75l-4.83-.41-1.89-4.46c-.34-.81-1.5-.81-1.84 0L9.19 8.63l-4.83.41c-.88.07-1.24 1.17-.57 1.75l3.67 3.18-1.1 4.72c-.2.86.73 1.54 1.49 1.08z"/></svg>',
)}")`;

const starTrackSx = {
  borderRadius: 1,
  display: "inline-block",
  flexShrink: 0,
  height: "1em",
  position: "relative",
  touchAction: "manipulation",
  width: `${MAX_STARS}em`,
  "&:focus-visible": {
    outline: "2px solid",
    outlineColor: "primary.main",
    outlineOffset: 2,
  },
} as const;

function starLayerSx(color: string) {
  return {
    backgroundColor: color,
    height: "100%",
    left: 0,
    position: "absolute",
    top: 0,
    width: "100%",
    WebkitMaskImage: STAR_MASK,
    WebkitMaskRepeat: "repeat-x",
    WebkitMaskSize: "1em 1em",
    maskImage: STAR_MASK,
    maskRepeat: "repeat-x",
    maskSize: "1em 1em",
  } as const;
}

function toastForResult(
  result: RateResult,
  mediaType: MediaType | null | undefined,
  restore: (status: MediaStatus) => Promise<unknown>,
) {
  if (result.fromSeasons && result.personalRating != null) {
    return {
      message: `Using your season average, ${result.personalRating}/10.`,
      severity: "success" as const,
    };
  }
  if (result.personalRating == null) {
    return { message: "Rating cleared.", severity: "success" as const };
  }

  if (!result.autoCompleted) {
    return {
      message: `Rated ${result.personalRating}/10.`,
      severity: "success" as const,
    };
  }

  const completed = statusLabel("COMPLETED", mediaType);
  return {
    message: `Rated ${result.personalRating}/10 · marked ${completed}.`,
    severity: "success" as const,
    action: {
      label: "Undo",
      onClick: () => {
        void restore(result.previousStatus);
      },
    },
  };
}
