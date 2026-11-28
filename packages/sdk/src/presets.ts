import {
  GENERIC_WEB_PRESET,
  IONIC_VUE_PRESET,
  REKA_UI_PRESET,
} from "@astrake/recorder-capture-web";

export {
  computeKeystrokeDelay,
  createRng,
  DEFAULT_PACING_RULES,
  GENERIC_WEB_PRESET,
  IONIC_VUE_PRESET,
  moveMouseHuman,
  PACING_PROFILE,
  REKA_UI_PRESET,
  resolvePauseMs,
  resolveUiPreset,
  resolveWaitMs,
  typeHuman,
  type BuiltinUiPresetName,
  type KeystrokeTrace,
  type PacingActionInput,
  type PacingMouseSession,
  type WebCalendarSelectors,
  type WebUiPreset,
} from "@astrake/recorder-capture-web";

export {
  BRAND_KIT_SCHEMA_VERSION,
  BrandKitSchema,
  DEFAULT_BRAND_KIT,
  DEFAULT_CALM_TRAINING_PACING,
  parseBrandKit,
  type BackdropConfig,
  type BrandKit,
  type CaptionStyle,
  type CursorTheme,
  type DeviceBezel,
  type KeyboardHud,
  type LowerThird,
  type PacingPauseMap,
  type PacingProfile,
  type PacingRule,
  type ShadowConfig,
  type SlateConfig,
  type UiFrameworkPreset,
  type UserCornerWatermark,
} from "@astrake/recorder-shared";

/** CamelCase alias for `REKA_UI_PRESET`. */
export const rekaUiPreset = REKA_UI_PRESET;
/** CamelCase alias for `IONIC_VUE_PRESET`. */
export const ionicVuePreset = IONIC_VUE_PRESET;
/** CamelCase alias for `GENERIC_WEB_PRESET`. */
export const genericWebPreset = GENERIC_WEB_PRESET;
