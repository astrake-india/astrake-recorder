import type { WebUiPreset } from "./types.js";

export const REKA_UI_PRESET: WebUiPreset = {
  name: "reka-ui",
  waitForReadySelectors: ["#app > *", '[data-slot="card"]', "main", "form"],
  busyIndicatorSelectors: ['[data-slot="skeleton"]', ".au-skeleton"],
  pointerIgnoreSelectors: [
    "[data-sonner-toaster]",
    "[data-sonner-toaster] *",
    'section[aria-label*="Notifications"]',
  ],
  dialogSelectors: ['[role="dialog"]', '[role="alertdialog"]', '[data-slot="dialog-content"]'],
  suppressSseEvents: ["notification", "broadcast"],
  appRootSelectors: ["#app > *", "#root > *", "main"],
  contentReadySelectors: ["main", "form", '[data-slot="card"]', "table", "nav"],
  skeletonSelectors: ['[data-slot="skeleton"]', ".au-skeleton"],
  comboboxInputSelectors: [
    'input[data-slot="command-input"]',
    "[data-reka-popper-content-wrapper] input",
    'input[role="combobox"]',
    '[role="combobox"] input',
  ],
  comboboxOptionSelectors: ['[data-slot="command-item"]', '[role="option"]'],
  calendarSelectors: {
    root: '[data-slot="calendar"]',
    nativeSelect: 'select[data-slot="native-select"]',
    dayCell: (iso) => `[data-slot="calendar-cell-trigger"][data-value="${iso}"]`,
    openButton: 'button[aria-label="Open Calendar"]',
  },
  injectedCss: `
[data-sonner-toaster],
[data-sonner-toaster] *,
section[aria-label*="Notifications"] {
  pointer-events: none !important;
}
`.trim(),
  themeClasses: ["dark"],
  themeStorageKeys: ["au-theme", "theme"],
  preferVisibleLocator: false,
};
