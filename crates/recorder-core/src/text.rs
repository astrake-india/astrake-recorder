use cosmic_text::{Align, Attrs, Buffer, Color as CosmicColor, Family, FontSystem, Metrics, Shaping, SwashCache, Weight, Wrap};
use tiny_skia::PixmapMut;

pub struct TextSpan<'a> {
    pub text: &'a str,
    pub color: [u8; 4],
    pub bold: bool,
}

pub struct TextEngine {
    pub font_system: FontSystem,
    pub swash_cache: SwashCache,
}

impl TextEngine {
    pub fn new() -> Self {
        Self {
            font_system: FontSystem::new(),
            swash_cache: SwashCache::new(),
        }
    }

    pub fn measure_and_layout<'a>(
        &mut self,
        spans: &[TextSpan<'a>],
        font_family: &str,
        font_size_px: f32,
        line_height_px: f32,
        max_width: f32,
        align: Align,
    ) -> (Buffer, f32, f32) {
        let mut buffer = Buffer::new(
            &mut self.font_system,
            Metrics::new(font_size_px.max(8.0), line_height_px.max(font_size_px + 2.0)),
        );
        buffer.set_wrap(&mut self.font_system, Wrap::Word);
        buffer.set_size(&mut self.font_system, Some(max_width.max(40.0)), None);

        let family = if font_family.is_empty() || font_family.eq_ignore_ascii_case("Inter") {
            Family::SansSerif
        } else {
            Family::Name(font_family)
        };
        let default_attrs = Attrs::new().family(family);

        let rich: Vec<(&str, Attrs)> = spans
            .iter()
            .map(|s| {
                let mut attrs = Attrs::new()
                    .family(family)
                    .color(CosmicColor::rgba(s.color[0], s.color[1], s.color[2], s.color[3]));
                if s.bold {
                    attrs = attrs.weight(Weight::BOLD);
                }
                (s.text, attrs)
            })
            .collect();

        buffer.set_rich_text(&mut self.font_system, rich, default_attrs, Shaping::Advanced);
        for line in buffer.lines.iter_mut() {
            line.set_align(Some(align));
        }
        buffer.shape_until_scroll(&mut self.font_system, false);

        let mut measured_w = 0.0_f32;
        let mut line_count = 0_usize;
        for run in buffer.layout_runs() {
            measured_w = measured_w.max(run.line_w);
            line_count += 1;
        }
        let measured_h = (line_count.max(1) as f32) * line_height_px;
        (buffer, measured_w, measured_h)
    }

    pub fn draw_buffer(
        &mut self,
        pixmap: &mut PixmapMut<'_>,
        buffer: &Buffer,
        origin_x: f32,
        origin_y: f32,
        fallback_color: [u8; 4],
        opacity: f32,
    ) {
        let pw = pixmap.width() as i32;
        let ph = pixmap.height() as i32;
        let data = pixmap.data_mut();
        let default_cosmic = CosmicColor::rgba(
            fallback_color[0],
            fallback_color[1],
            fallback_color[2],
            fallback_color[3],
        );

        for run in buffer.layout_runs() {
            for glyph in run.glyphs.iter() {
                let physical = glyph.physical((origin_x, origin_y + run.line_y), 1.0);
                let base_color = glyph.color_opt.unwrap_or(default_cosmic);
                let base_alpha_f = (base_color.a() as f32 / 255.0) * opacity.clamp(0.0, 1.0);
                if base_alpha_f <= 0.001 {
                    continue;
                }

                self.swash_cache.with_pixels(
                    &mut self.font_system,
                    physical.cache_key,
                    base_color,
                    |gx, gy, color| {
                        let px = physical.x + gx;
                        let py = physical.y + gy;
                        if px < 0 || py < 0 || px >= pw || py >= ph {
                            return;
                        }
                        let raw_a = color.a() as f32 * base_alpha_f;
                        let sa = raw_a.round().clamp(0.0, 255.0) as u32;
                        if sa == 0 {
                            return;
                        }
                        let sr = (color.r() as u32 * sa + 127) / 255;
                        let sg = (color.g() as u32 * sa + 127) / 255;
                        let sb = (color.b() as u32 * sa + 127) / 255;
                        let inv = 255 - sa;
                        let idx = (py as usize * pw as usize + px as usize) * 4;
                        data[idx] = (sr + (data[idx] as u32 * inv + 127) / 255).min(255) as u8;
                        data[idx + 1] =
                            (sg + (data[idx + 1] as u32 * inv + 127) / 255).min(255) as u8;
                        data[idx + 2] =
                            (sb + (data[idx + 2] as u32 * inv + 127) / 255).min(255) as u8;
                        data[idx + 3] =
                            (sa + (data[idx + 3] as u32 * inv + 127) / 255).min(255) as u8;
                    },
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn draw_simple_text(
        &mut self,
        pixmap: &mut PixmapMut<'_>,
        text: &str,
        font_family: &str,
        font_size_px: f32,
        color: [u8; 4],
        x: f32,
        y: f32,
        max_width: f32,
        align: Align,
        bold: bool,
        opacity: f32,
    ) -> (f32, f32) {
        let line_h = (font_size_px * 1.28).ceil();
        let spans = [TextSpan { text, color, bold }];
        let (buf, w, h) =
            self.measure_and_layout(&spans, font_family, font_size_px, line_h, max_width, align);
        self.draw_buffer(pixmap, &buf, x, y, color, opacity);
        (w, h)
    }
}

impl Default for TextEngine {
    fn default() -> Self {
        Self::new()
    }
}
