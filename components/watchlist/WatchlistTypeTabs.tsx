"use client";

import FormatListNumberedIcon from "@mui/icons-material/FormatListNumbered";
import { Chip, Tab, Tabs } from "@mui/material";
import type { MediaType } from "@prisma/client";
import type { ReactElement } from "react";
import { mediaTypeIcon, mediaTypeTabSx } from "@/lib/media-ui-helpers";

/*
 * Tab and Chip drop an `icon` created in a server component from the server's
 * HTML, so the page redraws in the browser. These create their icons here.
 */

export function WatchlistTypeTabs({
  selectedType,
  tabs,
}: {
  selectedType: MediaType;
  tabs: { href: string; label: string; type: MediaType }[];
}) {
  return (
    <Tabs
      allowScrollButtonsMobile
      scrollButtons="auto"
      sx={{
        minHeight: 35,
        "& .MuiTabs-indicator": { display: "none" },
        "& .MuiTab-root": {
          borderRadius: 1.5,
          color: "text.secondary",
          gap: 0.65,
          minHeight: 34,
          px: 1.35,
          textTransform: "none",
        },
        "& .Mui-selected": {
          bgcolor: "background.paper",
          boxShadow: 1,
          color: "text.primary",
        },
      }}
      value={selectedType}
      variant="scrollable"
    >
      {tabs.map(({ href, label, type }) => (
        <Tab
          component="a"
          href={href}
          icon={mediaTypeIcon(type) as ReactElement}
          iconPosition="start"
          key={type}
          label={label}
          sx={mediaTypeTabSx(type)}
          value={type}
        />
      ))}
    </Tabs>
  );
}

export function QueueCountChip({ count }: { count: number }) {
  return (
    <Chip
      icon={<FormatListNumberedIcon />}
      label={`${count} items`}
      size="small"
      variant="outlined"
    />
  );
}
