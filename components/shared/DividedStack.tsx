"use client";

import { Box, Stack, type StackProps } from "@mui/material";

/**
 * A Stack with a hairline between its children.
 *
 * Server components must use this rather than `<Stack divider={<Box />}>`:
 * MUI clones the divider, and an element created on the server can reach the
 * client as a lazy reference that can't be cloned, which fails the render.
 */
export function DividedStack(props: Omit<StackProps, "divider">) {
  return (
    <Stack
      {...props}
      divider={<Box sx={{ borderTop: 1, borderColor: "divider" }} />}
    />
  );
}
