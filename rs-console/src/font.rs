//! Fonts and the CPU side of the glyph atlas.

use cosmic_text::{
    fontdb, Attrs, Buffer, Family, FontSystem, Metrics, Shaping, Style, SwashCache, SwashContent,
    Weight, Wrap,
};
use rustc_hash::FxHashMap;

use crate::boxdraw;

/// First installed family wins; otherwise the system's generic monospace.
const FAMILIES: &[&str] = &[
    "SF Mono",
    "Menlo",
    "Cascadia Mono",
    "Consolas",
    "DejaVu Sans Mono",
    "Noto Sans Mono",
    "Liberation Mono",
];

/// Fonts that draw symbols as text where the system prefers a colour emoji.
const SYMBOLS: &[&str] = &[
    "Apple Symbols",
    "STIX Two Math",
    "Segoe UI Symbol",
    "Noto Sans Symbols 2",
    "Noto Sans Symbols",
    "DejaVu Sans",
];

pub const ATLAS: u32 = 2048;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Plane {
    Mask,
    Color,
}

/// One rasterised glyph: atlas position, size, and offset from the cell's top left.
#[derive(Clone, Copy, Debug)]
pub struct Quad {
    pub plane: Plane,
    pub u: u32,
    pub v: u32,
    pub w: u32,
    pub h: u32,
    pub x: i32,
    pub y: i32,
}

/// Pixels to copy into an atlas texture before the next draw.
pub struct Upload {
    pub plane: Plane,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub data: Vec<u8>,
}

/// Shelf packer: glyphs in a terminal have few distinct heights.
#[derive(Default)]
struct Shelves {
    shelves: Vec<(u32, u32, u32)>, // y, height, next x
}

impl Shelves {
    fn place(&mut self, w: u32, h: u32) -> Option<(u32, u32)> {
        // One spare pixel around each glyph.
        let (w, h) = (w + 1, h + 1);
        if let Some(s) = self
            .shelves
            .iter_mut()
            .filter(|s| s.1 >= h && s.1 <= h + h / 4 + 2 && s.2 + w <= ATLAS)
            .min_by_key(|s| s.1)
        {
            let at = (s.2, s.0);
            s.2 += w;
            return Some(at);
        }
        let y = self.shelves.last().map_or(0, |s| s.0 + s.1);
        if y + h > ATLAS || w > ATLAS {
            return None;
        }
        self.shelves.push((y, h, w));
        Some((0, y))
    }
}

pub struct Fonts {
    system: FontSystem,
    swash: SwashCache,
    family: Option<String>,
    size: f32,
    pub cell_w: u32,
    pub cell_h: u32,
    /// Single characters, the hot path. Key: code point, bold, italic, wide.
    chars: FxHashMap<u32, (u32, u32)>,
    clusters: FxHashMap<(String, u32), (u32, u32)>,
    quads: Vec<Quad>,
    mask: Shelves,
    color: Shelves,
    pub uploads: Vec<Upload>,
    /// Set when the atlas filled up and was emptied: every row must be rebuilt.
    pub evicted: bool,
    /// Reused buffer for the text of one cell.
    pub scratch: String,
}

impl Fonts {
    pub fn new(size_px: f32, family: Option<&str>) -> Self {
        let system = FontSystem::new();
        let has = |name: &str| {
            let query = fontdb::Query {
                families: &[fontdb::Family::Name(name)],
                ..Default::default()
            };
            system.db().query(&query).is_some()
        };
        let family = family
            .into_iter()
            .chain(FAMILIES.iter().copied())
            .find(|n| has(n))
            .map(str::to_owned);
        let mut fonts = Self {
            system,
            swash: SwashCache::new(),
            family,
            size: 0.0,
            cell_w: 1,
            cell_h: 1,
            chars: FxHashMap::default(),
            clusters: FxHashMap::default(),
            quads: Vec::new(),
            mask: Shelves::default(),
            color: Shelves::default(),
            uploads: Vec::new(),
            evicted: false,
            scratch: String::new(),
        };
        fonts.set_size(size_px);
        fonts
    }

    pub fn family(&self) -> &str {
        self.family.as_deref().unwrap_or("monospace")
    }

    pub fn set_size(&mut self, size_px: f32) {
        self.size = size_px;
        self.cell_h = (size_px * 1.2).ceil() as u32;
        // Average over a run: hinted single advances round differently.
        let buffer = self.shape("MMMMMMMMMM", size_px, 0);
        let w = buffer
            .layout_runs()
            .next()
            .map_or(size_px * 6.0, |r| r.line_w)
            / 10.0;
        self.cell_w = w.round().max(1.0) as u32;
        self.clear();
    }

    fn clear(&mut self) {
        self.chars.clear();
        self.clusters.clear();
        self.quads.clear();
        self.mask = Shelves::default();
        self.color = Shelves::default();
        self.uploads.clear();
        self.swash.image_cache.clear();
    }

    fn shape(&mut self, text: &str, size: f32, style: u32) -> Buffer {
        self.shape_in(None, text, size, style)
    }

    fn shape_in(&mut self, family: Option<&str>, text: &str, size: f32, style: u32) -> Buffer {
        let family = family
            .or(self.family.as_deref())
            .map_or(Family::Monospace, Family::Name);
        let mut attrs = Attrs::new().family(family);
        if style & BOLD != 0 {
            attrs = attrs.weight(Weight::BOLD);
        }
        if style & ITALIC != 0 {
            attrs = attrs.style(Style::Italic);
        }
        let mut buffer = Buffer::new_empty(Metrics::new(size, self.cell_h as f32));
        buffer.set_wrap(Wrap::None);
        buffer.set_size(None, None);
        buffer.set_text(text, &attrs, Shaping::Advanced, None);
        buffer.shape_until_scroll(&mut self.system, false);
        buffer
    }

    /// Quads for one cell's text. `style` combines [`BOLD`], [`ITALIC`], [`WIDE`].
    pub fn glyphs(&mut self, text: &str, style: u32) -> &[Quad] {
        let mut it = text.chars();
        let single = match (it.next(), it.next()) {
            (Some(c), None) => Some(c as u32 | style),
            _ => None,
        };
        let hit = match single {
            Some(key) => self.chars.get(&key).copied(),
            None => self.clusters.get(&(text.to_owned(), style)).copied(),
        };
        let (start, len) = hit.unwrap_or_else(|| {
            let range = self.rasterize(text, style).unwrap_or_else(|| {
                // Atlas full: start over. The caller redraws everything.
                self.clear();
                self.evicted = true;
                self.rasterize(text, style).unwrap_or((0, 0))
            });
            match single {
                Some(key) => self.chars.insert(key, range),
                None => self.clusters.insert((text.to_owned(), style), range),
            };
            range
        });
        &self.quads[start as usize..(start + len) as usize]
    }

    fn is_color(&mut self, buffer: &Buffer) -> bool {
        let keys: Vec<_> = buffer
            .layout_runs()
            .flat_map(|r| {
                r.glyphs
                    .iter()
                    .map(|g| g.physical((0.0, 0.0), 1.0).cache_key)
            })
            .collect();
        keys.into_iter().any(|key| {
            let image = self.swash.get_image_uncached(&mut self.system, key);
            image.is_some_and(|i| i.content == SwashContent::Color)
        })
    }

    /// `None` when the atlas has no room left.
    fn rasterize(&mut self, text: &str, style: u32) -> Option<(u32, u32)> {
        let start = self.quads.len() as u32;
        let mut chars = text.chars();
        if let (Some(c), None) = (chars.next(), chars.next()) {
            if let Some(data) = boxdraw::mask(c as u32, self.cell_w as usize, self.cell_h as usize)
            {
                let (w, h) = (self.cell_w, self.cell_h);
                self.push(Plane::Mask, w, h, 0, 0, data)?;
                return Some((start, 1));
            }
        }
        let room = (self.cell_w * if style & WIDE != 0 { 2 } else { 1 }) as f32;
        let mut family = None;
        let mut buffer = self.shape(text, self.size, style);
        // A symbol one cell wide, such as ⏺, is text unless the program adds
        // the emoji selector, which makes it two cells wide.
        if style & WIDE == 0 && self.is_color(&buffer) {
            for &name in SYMBOLS {
                let query = fontdb::Query {
                    families: &[fontdb::Family::Name(name)],
                    ..Default::default()
                };
                if self.system.db().query(&query).is_none() {
                    continue;
                }
                let plain = self.shape_in(Some(name), text, self.size, style);
                if !self.is_color(&plain) {
                    (family, buffer) = (Some(name), plain);
                    break;
                }
            }
        }
        let width = |b: &Buffer| b.layout_runs().next().map_or(0.0, |r| r.line_w);
        let mut w = width(&buffer);
        // Fallback fonts have their own widths. Shrink what would run into the
        // next cell, then centre the result.
        if w > room * 1.05 {
            buffer = self.shape_in(family, text, self.size * room / w, style);
            w = width(&buffer);
        }
        let dx = ((room - w) / 2.0).round();
        let placed: Vec<_> = buffer
            .layout_runs()
            .flat_map(|run| {
                let y = run.line_y.round();
                run.glyphs
                    .iter()
                    .map(move |g| g.physical((dx, y), 1.0))
                    .collect::<Vec<_>>()
            })
            .collect();
        for g in placed {
            let Some(img) = self.swash.get_image_uncached(&mut self.system, g.cache_key) else {
                continue;
            };
            let (w, h) = (img.placement.width, img.placement.height);
            if w == 0 || h == 0 {
                continue;
            }
            let (x, y) = (g.x + img.placement.left, g.y - img.placement.top);
            let (plane, data) = match img.content {
                SwashContent::Mask => (Plane::Mask, img.data),
                SwashContent::Color => (Plane::Color, img.data),
                // Not requested by cosmic-text; average it if it ever appears.
                SwashContent::SubpixelMask => (
                    Plane::Mask,
                    img.data
                        .chunks_exact(4)
                        .map(|p| ((p[0] as u16 + p[1] as u16 + p[2] as u16) / 3) as u8)
                        .collect(),
                ),
            };
            self.push(plane, w, h, x, y, data)?;
        }
        Some((start, self.quads.len() as u32 - start))
    }

    fn push(&mut self, plane: Plane, w: u32, h: u32, x: i32, y: i32, data: Vec<u8>) -> Option<()> {
        let shelves = match plane {
            Plane::Mask => &mut self.mask,
            Plane::Color => &mut self.color,
        };
        let (u, v) = shelves.place(w, h)?;
        self.uploads.push(Upload {
            plane,
            x: u,
            y: v,
            w,
            h,
            data,
        });
        self.quads.push(Quad {
            plane,
            u,
            v,
            w,
            h,
            x,
            y,
        });
        Some(())
    }
}

// Style bits sit above the 21 bits of a code point.
pub const BOLD: u32 = 1 << 24;
pub const ITALIC: u32 = 1 << 25;
pub const WIDE: u32 = 1 << 26;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shelves_never_overlap_and_report_full() {
        let mut s = Shelves::default();
        let mut placed: Vec<(u32, u32, u32, u32)> = Vec::new();
        let mut i = 0u32;
        while let Some((x, y)) = s.place(100 + i % 40, 100 + i % 7) {
            let (w, h) = (100 + i % 40, 100 + i % 7);
            assert!(x + w <= ATLAS && y + h <= ATLAS);
            for &(a, b, c, d) in &placed {
                assert!(x >= a + c || a >= x + w || y >= b + d || b >= y + h);
            }
            placed.push((x, y, w, h));
            i += 1;
        }
        assert!(placed.len() > 150, "only {} fitted", placed.len());
    }
}
