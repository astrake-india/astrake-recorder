import type { UiFrameworkPreset } from "@astrake/recorder-shared";

export interface WebCalendarSelectors {
  root: string;
  nativeSelect: string;
  dayCell: (isoDate: string) => string;
  openButton: string;
}

export interface WebUiPreset extends UiFrameworkPreset {
  appRootSelectors: string[];
  contentReadySelectors: string[];
  skeletonSelectors: string[];
  comboboxInputSelectors: string[];
  comboboxOptionSelectors: string[];
  calendarSelectors?: WebCalendarSelectors;
  injectedCss?: string;
  themeClasses?: string[];
  themeStorageKeys?: string[];
  preferVisibleLocator?: boolean;
  routerGlobalHints?: string[];
}
