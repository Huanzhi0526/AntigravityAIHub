const ICON_PATHS = {
  hub: "M3 5h18v14H3zM14 5v14",
  tasks: "M4 6l2 2 3-4M4 13l2 2 3-4M13 6h7m-7 7h7M4 20h16",
  prefs:
    "M3 7h4m5 0h9M3 17h10m5 0h3M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0",
  next: "M9 6l6 6-6 6",
  back: "M20 12H4m7-7-7 7 7 7",
  folder: "M3 19V5h7l2 3h9v11z",
  plus: "M5 12h14M12 5v14",
  send: "M12 20V4m-7 7 7-7 7 7",
  gpu: "M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  refresh: "M20 10a8 8 0 1 0-1 7M20 4v6h-6",
  save: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  chat: "M5 4h14q2 0 2 2v10q0 2-2 2H9l-5 3v-3q-1 0-1-2V6q0-2 2-2ZM7 9h10M7 13h6",
  image:
    "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l5-5 4 4 4-5 5 5M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0",
  video: "M3 6h12v12H3zM15 10l6-3v10l-6-3",
  mic: "M9 6a3 3 0 1 1 6 0v5a3 3 0 1 1-6 0ZM5 11a7 7 0 0 0 14 0M12 18v3",
  wave: "M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4",
  music: "M9 17V6l11-3v12M9 17a3 3 0 1 1-3-3h3M20 15a3 3 0 1 1-3-3h3",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6",
  compare: "M4 5h6v14H4zM14 5h6v14h-6z",
  doc: "M5 3h9l5 5v13H5zM14 3v5h5M9 12h6m-6 4h6",
  code: "M7 6l-5 6 5 6M17 6l5 6-5 6M14 3l-4 18",
  link: "M10 14l4-4m-6 1-3 3a4 4 0 0 0 6 6l3-3M10 7l3-3a4 4 0 0 1 6 6l-3 3",
  stop: "M5 5h14v14H5z",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  warning: "M12 3L2 20h20L12 3zm0 6v5m0 3.5v.5",
} as const;

export type IconName = keyof typeof ICON_PATHS;

export function renderIcon(name: IconName, className = "icon-svg"): string {
  return `<svg class="${className}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON_PATHS[name]}"/></svg>`;
}
