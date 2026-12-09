"use client";

import { Checkbox, FormControlLabel, type CheckboxProps } from "@mui/material";
import type { ReactNode } from "react";

/**
 * A small labelled checkbox for server-rendered forms.
 *
 * FormControlLabel reads the props of its `control`, and a Checkbox created in
 * a server component can arrive as a lazy reference with no props, which fails
 * the render. Creating it here avoids that (see also DividedStack).
 */
export function CheckboxField({
  label,
  ...checkboxProps
}: { label: ReactNode } & Omit<CheckboxProps, "size">) {
  return (
    <FormControlLabel
      control={<Checkbox {...checkboxProps} size="small" />}
      label={label}
    />
  );
}
