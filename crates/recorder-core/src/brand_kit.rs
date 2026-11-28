use serde::{Deserialize, Serialize};
use tiny_skia::{Color, ColorU8, PremultipliedColorU8};

pub const BRAND_KIT_SCHEMA_VERSION: &str = "1.0.0";

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SlateTransition {
    None,
    #[default]
    Fade,
    SlideUp,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SlateConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub subtitle: Option<String>,
    #[serde(default)]
    pub logo_path: Option<String>,
    #[serde(default = "default_slate_duration_ms")]
    pub duration_ms: u32,
    #[serde(default = "default_slate_bg")]
    pub background: String,
    #[serde(default = "default_slate_text")]
    pub text_color: String,
    #[serde(default = "default_accent_color")]
    pub accent_color: String,
    #[serde(default)]
    pub transition: SlateTransition,
}

impl Default for SlateConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            title: None,
            subtitle: None,
            logo_path: None,
            duration_ms: default_slate_duration_ms(),
            background: default_slate_bg(),
            text_color: default_slate_text(),
            accent_color: default_accent_color(),
            transition: SlateTransition::Fade,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum BackdropKind {
    Solid,
    #[default]
    Gradient,
    Wallpaper,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackdropConfig {
    #[serde(default)]
    pub kind: BackdropKind,
    #[serde(default = "default_backdrop_colors")]
    pub colors: Vec<String>,
    #[serde(default = "default_backdrop_angle")]
    pub angle_deg: f64,
    #[serde(default)]
    pub image_path: Option<String>,
    #[serde(default = "default_padding_px")]
    pub padding_px: u32,
    #[serde(default = "default_border_radius_px")]
    pub border_radius_px: u32,
}

impl Default for BackdropConfig {
    fn default() -> Self {
        Self {
            kind: BackdropKind::Gradient,
            colors: default_backdrop_colors(),
            angle_deg: default_backdrop_angle(),
            image_path: None,
            padding_px: default_padding_px(),
            border_radius_px: default_border_radius_px(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum DeviceBezelKind {
    None,
    #[default]
    MacosWindow,
    WindowsWindow,
    BrowserChrome,
    Iphone,
    Pixel,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum BezelTheme {
    #[default]
    Dark,
    Light,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceBezel {
    #[serde(default)]
    pub kind: DeviceBezelKind,
    #[serde(default)]
    pub theme: BezelTheme,
    #[serde(default = "default_true")]
    pub show_traffic_lights: bool,
    #[serde(default)]
    pub title_bar_text: Option<String>,
}

impl Default for DeviceBezel {
    fn default() -> Self {
        Self {
            kind: DeviceBezelKind::MacosWindow,
            theme: BezelTheme::Dark,
            show_traffic_lights: true,
            title_bar_text: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShadowConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default = "default_shadow_blur")]
    pub blur_px: f64,
    #[serde(default)]
    pub spread_px: f64,
    #[serde(default)]
    pub offset_x: f64,
    #[serde(default = "default_shadow_offset_y")]
    pub offset_y: f64,
    #[serde(default = "default_shadow_color")]
    pub color: String,
}

impl Default for ShadowConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            blur_px: default_shadow_blur(),
            spread_px: 0.0,
            offset_x: 0.0,
            offset_y: default_shadow_offset_y(),
            color: default_shadow_color(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum CursorStyle {
    #[default]
    Macos,
    Windows,
    Pointer,
    #[serde(alias = "ring")]
    HighlightRing,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum CursorSmoothing {
    #[default]
    Spring,
    Linear,
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CursorTheme {
    #[serde(default)]
    pub style: CursorStyle,
    #[serde(default = "default_cursor_size")]
    pub size_px: f64,
    #[serde(default)]
    pub smoothing: CursorSmoothing,
    #[serde(default = "default_true")]
    pub motion_blur: bool,
    #[serde(default = "default_ripple_color")]
    pub click_ripple_color: String,
    #[serde(default = "default_ripple_radius")]
    pub click_ripple_radius_px: f64,
}

impl Default for CursorTheme {
    fn default() -> Self {
        Self {
            style: CursorStyle::Macos,
            size_px: default_cursor_size(),
            smoothing: CursorSmoothing::Spring,
            motion_blur: true,
            click_ripple_color: default_ripple_color(),
            click_ripple_radius_px: default_ripple_radius(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum CaptionPosition {
    #[default]
    Bottom,
    Top,
    Center,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum CaptionRenderStyle {
    #[default]
    Pill,
    Karaoke,
    Subtitle,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CaptionStyle {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub position: CaptionPosition,
    #[serde(default)]
    pub style: CaptionRenderStyle,
    #[serde(default = "default_font_family")]
    pub font_family: String,
    #[serde(default = "default_caption_font_size")]
    pub font_size_px: f64,
    #[serde(default = "default_white")]
    pub text_color: String,
    #[serde(default = "default_caption_highlight")]
    pub highlight_color: String,
    #[serde(default = "default_caption_bg")]
    pub background_color: String,
    #[serde(default = "default_max_lines")]
    pub max_lines: u32,
}

impl Default for CaptionStyle {
    fn default() -> Self {
        Self {
            enabled: true,
            position: CaptionPosition::Bottom,
            style: CaptionRenderStyle::Pill,
            font_family: default_font_family(),
            font_size_px: default_caption_font_size(),
            text_color: default_white(),
            highlight_color: default_caption_highlight(),
            background_color: default_caption_bg(),
            max_lines: default_max_lines(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum LowerThirdPosition {
    #[default]
    BottomLeft,
    BottomRight,
    TopLeft,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LowerThird {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub position: LowerThirdPosition,
    #[serde(default = "default_font_family")]
    pub font_family: String,
    #[serde(default = "default_lower_third_bg")]
    pub background_color: String,
    #[serde(default = "default_lower_third_text")]
    pub text_color: String,
    #[serde(default = "default_accent_color")]
    pub accent_color: String,
    #[serde(default = "default_lower_third_duration_ms")]
    pub duration_ms: u32,
}

impl Default for LowerThird {
    fn default() -> Self {
        Self {
            enabled: true,
            position: LowerThirdPosition::BottomLeft,
            font_family: default_font_family(),
            background_color: default_lower_third_bg(),
            text_color: default_lower_third_text(),
            accent_color: default_accent_color(),
            duration_ms: default_lower_third_duration_ms(),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum KeyboardHudPosition {
    #[default]
    BottomCenter,
    BottomRight,
    TopRight,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KeyboardHud {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub position: KeyboardHudPosition,
    #[serde(default)]
    pub theme: BezelTheme,
    #[serde(default = "default_true")]
    pub mask_sensitive: bool,
}

impl Default for KeyboardHud {
    fn default() -> Self {
        Self {
            enabled: true,
            position: KeyboardHudPosition::BottomCenter,
            theme: BezelTheme::Dark,
            mask_sensitive: true,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum CornerPosition {
    TopLeft,
    TopRight,
    BottomLeft,
    #[default]
    BottomRight,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UserCornerWatermark {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub image_path: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub position: CornerPosition,
    #[serde(default = "default_watermark_opacity")]
    pub opacity: f64,
    #[serde(default = "default_one")]
    pub scale: f64,
    #[serde(default = "default_watermark_margin")]
    pub margin_px: u32,
}

impl Default for UserCornerWatermark {
    fn default() -> Self {
        Self {
            enabled: false,
            image_path: None,
            text: None,
            position: CornerPosition::BottomRight,
            opacity: default_watermark_opacity(),
            scale: default_one(),
            margin_px: default_watermark_margin(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BrandKit {
    #[serde(default = "default_schema_version")]
    pub schema_version: String,
    #[serde(default = "default_brand_name")]
    pub name: String,
    #[serde(default)]
    pub intro_slate: SlateConfig,
    #[serde(default)]
    pub outro_slate: SlateConfig,
    #[serde(default)]
    pub backdrop: BackdropConfig,
    #[serde(default)]
    pub bezel: DeviceBezel,
    #[serde(default)]
    pub shadow: ShadowConfig,
    #[serde(default)]
    pub cursor: CursorTheme,
    #[serde(default)]
    pub captions: CaptionStyle,
    #[serde(default)]
    pub lower_thirds: LowerThird,
    #[serde(default)]
    pub keyboard_hud: KeyboardHud,
    #[serde(default)]
    pub watermark: UserCornerWatermark,
}

impl Default for BrandKit {
    fn default() -> Self {
        Self {
            schema_version: default_schema_version(),
            name: default_brand_name(),
            intro_slate: SlateConfig::default(),
            outro_slate: SlateConfig::default(),
            backdrop: BackdropConfig::default(),
            bezel: DeviceBezel::default(),
            shadow: ShadowConfig::default(),
            cursor: CursorTheme::default(),
            captions: CaptionStyle::default(),
            lower_thirds: LowerThird::default(),
            keyboard_hud: KeyboardHud::default(),
            watermark: UserCornerWatermark::default(),
        }
    }
}

fn default_true() -> bool {
    true
}
fn default_one() -> f64 {
    1.0
}
fn default_schema_version() -> String {
    BRAND_KIT_SCHEMA_VERSION.to_string()
}
fn default_brand_name() -> String {
    "default-studio".to_string()
}
fn default_slate_duration_ms() -> u32 {
    2000
}
fn default_slate_bg() -> String {
    "#09090B".to_string()
}
fn default_slate_text() -> String {
    "#FAFAFA".to_string()
}
fn default_accent_color() -> String {
    "#3B82F6".to_string()
}
fn default_backdrop_colors() -> Vec<String> {
    vec!["#0F172A".to_string(), "#1E293B".to_string()]
}
fn default_backdrop_angle() -> f64 {
    135.0
}
fn default_padding_px() -> u32 {
    48
}
fn default_border_radius_px() -> u32 {
    16
}
fn default_shadow_blur() -> f64 {
    36.0
}
fn default_shadow_offset_y() -> f64 {
    18.0
}
fn default_shadow_color() -> String {
    "rgba(0, 0, 0, 0.45)".to_string()
}
fn default_cursor_size() -> f64 {
    24.0
}
fn default_ripple_color() -> String {
    "rgba(59, 130, 246, 0.45)".to_string()
}
fn default_ripple_radius() -> f64 {
    28.0
}
fn default_font_family() -> String {
    "Inter".to_string()
}
fn default_caption_font_size() -> f64 {
    28.0
}
fn default_white() -> String {
    "#FFFFFF".to_string()
}
fn default_caption_highlight() -> String {
    "#38BDF8".to_string()
}
fn default_caption_bg() -> String {
    "rgba(15, 23, 42, 0.82)".to_string()
}
fn default_max_lines() -> u32 {
    2
}
fn default_lower_third_bg() -> String {
    "rgba(15, 23, 42, 0.88)".to_string()
}
fn default_lower_third_text() -> String {
    "#F8FAFC".to_string()
}
fn default_lower_third_duration_ms() -> u32 {
    3000
}
fn default_watermark_opacity() -> f64 {
    0.75
}
fn default_watermark_margin() -> u32 {
    24
}

/// Parses `#RGB`, `#RRGGBB`, `#RRGGBBAA`, `rgb(r,g,b)`, `rgba(r,g,b,a)` into RGBA `[u8; 4]`.
pub fn parse_css_color(input: &str, fallback: [u8; 4]) -> [u8; 4] {
    let s = input.trim();
    if let Some(hex) = s.strip_prefix('#') {
        match hex.len() {
            3 => {
                let b = hex.as_bytes();
                let r = u8::from_str_radix(&format!("{}{}", b[0] as char, b[0] as char), 16);
                let g = u8::from_str_radix(&format!("{}{}", b[1] as char, b[1] as char), 16);
                let bl = u8::from_str_radix(&format!("{}{}", b[2] as char, b[2] as char), 16);
                if let (Ok(r), Ok(g), Ok(bl)) = (r, g, bl) {
                    return [r, g, bl, 255];
                }
            }
            6 => {
                if let (Ok(r), Ok(g), Ok(b)) = (
                    u8::from_str_radix(&hex[0..2], 16),
                    u8::from_str_radix(&hex[2..4], 16),
                    u8::from_str_radix(&hex[4..6], 16),
                ) {
                    return [r, g, b, 255];
                }
            }
            8 => {
                if let (Ok(r), Ok(g), Ok(b), Ok(a)) = (
                    u8::from_str_radix(&hex[0..2], 16),
                    u8::from_str_radix(&hex[2..4], 16),
                    u8::from_str_radix(&hex[4..6], 16),
                    u8::from_str_radix(&hex[6..8], 16),
                ) {
                    return [r, g, b, a];
                }
            }
            _ => {}
        }
        return fallback;
    }

    let lower = s.to_ascii_lowercase();
    if let Some(inner) = lower
        .strip_prefix("rgba(")
        .and_then(|v| v.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() == 4 {
            if let (Ok(r), Ok(g), Ok(b), Ok(a)) = (
                parts[0].parse::<f64>(),
                parts[1].parse::<f64>(),
                parts[2].parse::<f64>(),
                parts[3].parse::<f64>(),
            ) {
                let alpha = if a <= 1.0 { a * 255.0 } else { a };
                return [
                    r.clamp(0.0, 255.0) as u8,
                    g.clamp(0.0, 255.0) as u8,
                    b.clamp(0.0, 255.0) as u8,
                    alpha.clamp(0.0, 255.0) as u8,
                ];
            }
        }
    } else if let Some(inner) = lower
        .strip_prefix("rgb(")
        .and_then(|v| v.strip_suffix(')'))
    {
        let parts: Vec<&str> = inner.split(',').map(|p| p.trim()).collect();
        if parts.len() == 3 {
            if let (Ok(r), Ok(g), Ok(b)) = (
                parts[0].parse::<f64>(),
                parts[1].parse::<f64>(),
                parts[2].parse::<f64>(),
            ) {
                return [
                    r.clamp(0.0, 255.0) as u8,
                    g.clamp(0.0, 255.0) as u8,
                    b.clamp(0.0, 255.0) as u8,
                    255,
                ];
            }
        }
    }

    fallback
}

pub fn rgba_to_skia_color(rgba: [u8; 4]) -> Color {
    Color::from_rgba8(rgba[0], rgba[1], rgba[2], rgba[3])
}

pub fn rgba_to_premultiplied_u8(rgba: [u8; 4]) -> PremultipliedColorU8 {
    ColorU8::from_rgba(rgba[0], rgba[1], rgba[2], rgba[3]).premultiply()
}
