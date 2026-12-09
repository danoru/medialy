"use client";

import { Box, Tooltip, type BoxProps } from "@mui/material";

/**
 * Focusable content with an explanation on hover, tap or focus.
 *
 * Tooltip clones its child, which fails for an element created in a server
 * component, so the wrapper is created here (see also DividedStack).
 */
export function HelpTooltip({
  children,
  help,
  sx,
  ...boxProps
}: Omit<BoxProps, "title"> & { help: string }) {
  return (
    <Tooltip
      arrow
      enterTouchDelay={0}
      placement="top"
      slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}
      title={help}
    >
      <Box
        {...boxProps}
        sx={[{ cursor: "help" }, ...(Array.isArray(sx) ? sx : [sx])]}
        tabIndex={0}
      >
        {children}
      </Box>
    </Tooltip>
  );
}
