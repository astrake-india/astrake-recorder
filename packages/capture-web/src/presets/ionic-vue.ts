import type { WebUiPreset } from "./types.js";

export const IONIC_VUE_PRESET: WebUiPreset = {
  name: "ionic-vue",
  waitForReadySelectors: ["#app > *", "ion-app", "ion-content"],
  busyIndicatorSelectors: ["ion-skeleton-text", "ion-spinner"],
  pointerIgnoreSelectors: ["ion-toast"],
  dialogSelectors: ["ion-modal", "ion-alert", '[role="dialog"]', '[role="alertdialog"]'],
  suppressSseEvents: ["notification", "broadcast"],
  appRootSelectors: ["#app > *", "ion-app"],
  contentReadySelectors: ["ion-content", "main", "form", "ion-list", "ion-card"],
  skeletonSelectors: ["ion-skeleton-text"],
  comboboxInputSelectors: [
    "ion-searchbar input",
    'input[role="combobox"]',
    '[role="combobox"] input',
  ],
  comboboxOptionSelectors: ['ion-item[role="option"]', '[role="option"]'],
  themeClasses: ["dark", "ion-palette-dark"],
  themeStorageKeys: ["theme", "ionic-theme"],
  preferVisibleLocator: true,
};
