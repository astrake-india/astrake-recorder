import type { WebUiPreset } from "./types.js";

export const GENERIC_WEB_PRESET: WebUiPreset = {
  name: "generic-web",
  waitForReadySelectors: ["#app > *", "#root > *", "main", "body > *"],
  busyIndicatorSelectors: ['[aria-busy="true"]', "[data-skeleton]", ".skeleton"],
  pointerIgnoreSelectors: [],
  dialogSelectors: ['[role="dialog"]', '[role="alertdialog"]', "dialog[open]"],
  suppressSseEvents: [],
  appRootSelectors: ["#app > *", "#root > *", "main", "body > *"],
  contentReadySelectors: ["main", "form", "article", "section", "table", "nav", '[role="main"]'],
  skeletonSelectors: ['[aria-busy="true"]', "[data-skeleton]", ".skeleton"],
  comboboxInputSelectors: ['input[role="combobox"]', '[role="combobox"] input'],
  comboboxOptionSelectors: ['[role="option"]'],
  calendarSelectors: {
    root: '[role="dialog"] [role="grid"], [data-slot="calendar"]',
    nativeSelect: "select",
    dayCell: (iso) => `[data-value="${iso}"]`,
    openButton: 'button[aria-label="Open Calendar"]',
  },
  themeClasses: ["dark"],
  themeStorageKeys: ["theme"],
  preferVisibleLocator: false,
};
