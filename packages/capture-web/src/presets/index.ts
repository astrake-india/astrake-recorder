import { GENERIC_WEB_PRESET } from "./generic-web.js";
import { IONIC_VUE_PRESET } from "./ionic-vue.js";
import { REKA_UI_PRESET } from "./reka-ui.js";
import type { WebUiPreset } from "./types.js";

export type { WebCalendarSelectors, WebUiPreset } from "./types.js";
export { GENERIC_WEB_PRESET } from "./generic-web.js";
export { REKA_UI_PRESET } from "./reka-ui.js";
export { IONIC_VUE_PRESET } from "./ionic-vue.js";

export type BuiltinUiPresetName = "generic-web" | "reka-ui" | "ionic-vue";

const PRESET_MAP: Record<BuiltinUiPresetName, WebUiPreset> = {
  "generic-web": GENERIC_WEB_PRESET,
  "reka-ui": REKA_UI_PRESET,
  "ionic-vue": IONIC_VUE_PRESET,
};

/**
 * Resolves a built-in preset name or merges a custom preset against generic-web defaults.
 */
export function resolveUiPreset(preset?: BuiltinUiPresetName | WebUiPreset): WebUiPreset {
  if (!preset) return GENERIC_WEB_PRESET;
  if (typeof preset === "string") {
    return PRESET_MAP[preset] ?? GENERIC_WEB_PRESET;
  }
  return {
    ...GENERIC_WEB_PRESET,
    ...preset,
    appRootSelectors: preset.appRootSelectors ?? GENERIC_WEB_PRESET.appRootSelectors,
    contentReadySelectors: preset.contentReadySelectors ?? GENERIC_WEB_PRESET.contentReadySelectors,
    skeletonSelectors: preset.skeletonSelectors ?? GENERIC_WEB_PRESET.skeletonSelectors,
    comboboxInputSelectors:
      preset.comboboxInputSelectors ?? GENERIC_WEB_PRESET.comboboxInputSelectors,
    comboboxOptionSelectors:
      preset.comboboxOptionSelectors ?? GENERIC_WEB_PRESET.comboboxOptionSelectors,
  };
}
