//! Box-drawing and block characters, drawn to fill the cell exactly.
//!
//! Font glyphs for these rarely match the cell size, which leaves gaps in TUI
//! borders. Characters not covered here (dashed and double lines) use the font.

/// Coverage mask of `w * h` bytes, or `None` when the font should draw `cp`.
pub fn mask(cp: u32, w: usize, h: usize) -> Option<Vec<u8>> {
    let mut c = Canvas {
        w,
        h,
        px: vec![0; w * h],
    };
    match cp {
        0x2500..=0x257f => {
            if (0x256d..=0x2570).contains(&cp) {
                c.arc(cp);
            } else {
                c.arms(arms(cp)?);
            }
        }
        0x2580..=0x259f => c.block(cp),
        _ => return None,
    }
    Some(c.px)
}

/// Line weight (0 none, 1 light, 2 heavy) of the up, right, down, left arms.
fn arms(cp: u32) -> Option<[u8; 4]> {
    // Each run below follows the order of the Unicode chart.
    const TEE: [[u8; 3]; 8] = [
        // [first end of the bar, stem, second end of the bar]
        [1, 1, 1],
        [1, 2, 1],
        [2, 1, 1],
        [1, 1, 2],
        [2, 1, 2],
        [2, 2, 1],
        [1, 2, 2],
        [2, 2, 2],
    ];
    const HTEE: [[u8; 3]; 8] = [
        // [left, stem, right]
        [1, 1, 1],
        [2, 1, 1],
        [1, 1, 2],
        [2, 1, 2],
        [1, 2, 1],
        [2, 2, 1],
        [1, 2, 2],
        [2, 2, 2],
    ];
    const CROSS: [[u8; 4]; 16] = [
        [1, 1, 1, 1],
        [1, 1, 1, 2],
        [1, 2, 1, 1],
        [1, 2, 1, 2],
        [2, 1, 1, 1],
        [1, 1, 2, 1],
        [2, 1, 2, 1],
        [2, 1, 1, 2],
        [2, 2, 1, 1],
        [1, 1, 2, 2],
        [1, 2, 2, 1],
        [2, 2, 1, 2],
        [1, 2, 2, 2],
        [2, 1, 2, 2],
        [2, 2, 2, 1],
        [2, 2, 2, 2],
    ];
    // Corners: (vertical weight, horizontal weight).
    const CORNER: [(u8, u8); 4] = [(1, 1), (1, 2), (2, 1), (2, 2)];
    let i = |base: u32| (cp - base) as usize;
    Some(match cp {
        0x2500 => [0, 1, 0, 1],
        0x2501 => [0, 2, 0, 2],
        0x2502 => [1, 0, 1, 0],
        0x2503 => [2, 0, 2, 0],
        0x250c..=0x250f => {
            let (v, h) = CORNER[i(0x250c)];
            [0, h, v, 0]
        }
        0x2510..=0x2513 => {
            let (v, h) = CORNER[i(0x2510)];
            [0, 0, v, h]
        }
        0x2514..=0x2517 => {
            let (v, h) = CORNER[i(0x2514)];
            [v, h, 0, 0]
        }
        0x2518..=0x251b => {
            let (v, h) = CORNER[i(0x2518)];
            [v, 0, 0, h]
        }
        0x251c..=0x2523 => {
            let [u, r, d] = TEE[i(0x251c)];
            [u, r, d, 0]
        }
        0x2524..=0x252b => {
            let [u, l, d] = TEE[i(0x2524)];
            [u, 0, d, l]
        }
        0x252c..=0x2533 => {
            let [l, d, r] = HTEE[i(0x252c)];
            [0, r, d, l]
        }
        0x2534..=0x253b => {
            let [l, u, r] = HTEE[i(0x2534)];
            [u, r, 0, l]
        }
        0x253c..=0x254b => CROSS[i(0x253c)],
        0x2574 => [0, 0, 0, 1],
        0x2575 => [1, 0, 0, 0],
        0x2576 => [0, 1, 0, 0],
        0x2577 => [0, 0, 1, 0],
        0x2578 => [0, 0, 0, 2],
        0x2579 => [2, 0, 0, 0],
        0x257a => [0, 2, 0, 0],
        0x257b => [0, 0, 2, 0],
        0x257c => [0, 2, 0, 1],
        0x257d => [1, 0, 2, 0],
        0x257e => [0, 1, 0, 2],
        0x257f => [2, 0, 1, 0],
        _ => return None,
    })
}

struct Canvas {
    w: usize,
    h: usize,
    px: Vec<u8>,
}

impl Canvas {
    fn fill(&mut self, x0: usize, y0: usize, x1: usize, y1: usize, a: u8) {
        for y in y0..y1.min(self.h) {
            for x in x0..x1.min(self.w) {
                self.px[y * self.w + x] = a;
            }
        }
    }

    fn light(&self) -> usize {
        (self.w as f32 / 8.0).round().max(1.0) as usize
    }

    fn arms(&mut self, [u, r, d, l]: [u8; 4]) {
        let light = self.light();
        let t = |weight: u8| light * weight as usize;
        // Arms run past the centre by half the crossing line, so corners close.
        let v = t(u.max(d));
        let hz = t(l.max(r));
        let (cx, cy) = ((self.w - v.min(self.w)) / 2, (self.h - hz.min(self.h)) / 2);
        let at = |full: usize, thick: usize| (full - thick.min(full)) / 2;
        if u > 0 {
            let x = at(self.w, t(u));
            self.fill(x, 0, x + t(u), cy + hz.max(1), 255);
        }
        if d > 0 {
            let x = at(self.w, t(d));
            self.fill(x, cy, x + t(d), self.h, 255);
        }
        if l > 0 {
            let y = at(self.h, t(l));
            self.fill(0, y, cx + v.max(1), y + t(l), 255);
        }
        if r > 0 {
            let y = at(self.h, t(r));
            self.fill(cx, y, self.w, y + t(r), 255);
        }
    }

    /// Rounded corners: a quarter circle joined to straight ends.
    fn arc(&mut self, cp: u32) {
        let t = self.light() as f32;
        // Line centres, matching `arms` so the pieces line up.
        let cx = ((self.w - self.light()) / 2) as f32 + t / 2.0;
        let cy = ((self.h - self.light()) / 2) as f32 + t / 2.0;
        // Which way the two arms point: ╭ right+down, ╮ left+down, ╯ left+up, ╰ right+up.
        let (sx, sy) = match cp {
            0x256d => (1.0, 1.0),
            0x256e => (-1.0, 1.0),
            0x256f => (-1.0, -1.0),
            _ => (1.0, -1.0),
        };
        let r = (self.w as f32 - cx).min(cx).min(self.h as f32 / 2.0);
        for y in 0..self.h {
            for x in 0..self.w {
                // Position relative to the corner, with the arms pointing to +x and +y.
                let px = (x as f32 + 0.5 - cx) * sx;
                let py = (y as f32 + 0.5 - cy) * sy;
                let dist = if px < r && py < r {
                    if px < -t || py < -t {
                        f32::MAX
                    } else {
                        ((px - r).hypot(py - r) - r).abs()
                    }
                } else if py >= r {
                    px.abs()
                } else {
                    py.abs()
                };
                let a = (t / 2.0 + 0.5 - dist).clamp(0.0, 1.0);
                self.px[y * self.w + x] = (a * 255.0).round() as u8;
            }
        }
    }

    fn block(&mut self, cp: u32) {
        let (w, h) = (self.w, self.h);
        let eighth = |full: usize, n: usize| ((full * n) as f32 / 8.0).round() as usize;
        match cp {
            0x2580 => self.fill(0, 0, w, eighth(h, 4), 255),
            0x2581..=0x2588 => self.fill(0, h - eighth(h, (cp - 0x2580) as usize), w, h, 255),
            0x2589..=0x258f => self.fill(0, 0, eighth(w, (0x2590 - cp) as usize), h, 255),
            0x2590 => self.fill(eighth(w, 4), 0, w, h, 255),
            0x2591..=0x2593 => self.fill(0, 0, w, h, 64 * (cp - 0x2590) as u8),
            0x2594 => self.fill(0, 0, w, eighth(h, 1), 255),
            0x2595 => self.fill(w - eighth(w, 1), 0, w, h, 255),
            _ => {
                // Quadrants as bits: 1 upper left, 2 upper right, 4 lower left, 8 lower right.
                const Q: [u8; 10] = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14];
                let q = Q[(cp - 0x2596) as usize];
                let (mx, my) = (eighth(w, 4), eighth(h, 4));
                for (bit, x0, y0, x1, y1) in [
                    (1, 0, 0, mx, my),
                    (2, mx, 0, w, my),
                    (4, 0, my, mx, h),
                    (8, mx, my, w, h),
                ] {
                    if q & bit != 0 {
                        self.fill(x0, y0, x1, y1, 255);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 16;
    const H: usize = 34;

    fn edges(ch: char) -> [bool; 4] {
        let m = mask(ch as u32, W, H).unwrap();
        [
            (0..W).any(|x| m[x] > 200),
            (0..H).any(|y| m[y * W + W - 1] > 200),
            (0..W).any(|x| m[(H - 1) * W + x] > 200),
            (0..H).any(|y| m[y * W] > 200),
        ]
    }

    #[test]
    fn lines_reach_exactly_the_edges_they_connect_to() {
        for (ch, want) in [
            ('─', [false, true, false, true]),
            ('│', [true, false, true, false]),
            ('┌', [false, true, true, false]),
            ('┛', [true, false, false, true]),
            ('├', [true, true, true, false]),
            ('┤', [true, false, true, true]),
            ('┬', [false, true, true, true]),
            ('┴', [true, true, false, true]),
            ('╋', [true, true, true, true]),
            ('╭', [false, true, true, false]),
            ('╮', [false, false, true, true]),
            ('╯', [true, false, false, true]),
            ('╰', [true, true, false, false]),
        ] {
            assert_eq!(edges(ch), want, "{ch}");
        }
    }

    #[test]
    fn rounded_corners_line_up_with_straight_lines() {
        let row = |ch: char, y: usize| mask(ch as u32, W, H).unwrap()[y * W..][..W].to_vec();
        let close = |a: Vec<u8>, b: Vec<u8>| a.iter().zip(&b).all(|(a, b)| a.abs_diff(*b) < 16);
        assert!(close(row('╭', H - 1), row('│', H - 1)));
        let col = |ch: char| {
            let m = mask(ch as u32, W, H).unwrap();
            (0..H).map(|y| m[y * W + W - 1]).collect::<Vec<_>>()
        };
        assert!(close(col('╭'), col('─')));
    }

    #[test]
    fn halves_tile_without_a_gap_or_overlap() {
        for (a, b) in [('▀', '▄'), ('▌', '▐'), ('▚', '▞')] {
            let (a, b) = (mask(a as u32, W, H).unwrap(), mask(b as u32, W, H).unwrap());
            assert!(a.iter().zip(&b).all(|(x, y)| x ^ y == 255));
        }
        assert!(mask('█' as u32, W, H).unwrap().iter().all(|&a| a == 255));
    }

    #[test]
    fn uncovered_characters_fall_back_to_the_font() {
        for ch in ['═', '┄', 'A'] {
            assert!(mask(ch as u32, W, H).is_none());
        }
    }
}
