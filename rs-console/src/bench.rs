//! Measurements, and drawing to a file.

use std::{
    path::Path,
    time::{Duration, Instant},
};

use serde_json::json;

use crate::{
    app::View,
    font::Fonts,
    gpu::{Gpu, Scene},
    screen::Screen,
    Error, Options,
};

const WARMUP: usize = 30;
const FRAMES: usize = 360;
const KEYS: usize = 80;
const SCROLL_BYTES: usize = 32_000_000;

fn ms(d: Duration) -> f64 {
    (d.as_secs_f64() * 1e5).round() / 100.0
}

fn percentile(values: &mut [Duration], p: f64) -> f64 {
    values.sort_unstable();
    values
        .get(((values.len() as f64 * p) as usize).min(values.len().saturating_sub(1)))
        .copied()
        .map_or(0.0, ms)
}

/// Three phases: full-screen repaints, single keystrokes, then bulk output.
pub struct Bench {
    frames: Vec<String>,
    started: Instant,
    first: Option<f64>,
    n: usize,
    hidden: usize,
    last: Instant,
    began: Instant,
    cpu: Vec<Duration>,
    gaps: Vec<Duration>,
    fps: f64,
}

impl Bench {
    pub fn new(o: &Options, started: Instant) -> Result<Self, Error> {
        let frames = match &o.frames {
            Some(path) => serde_json::from_str(&std::fs::read_to_string(path)?)?,
            None => synthetic(o.cols, o.rows),
        };
        if frames.is_empty() {
            return Err("the frames file is empty".into());
        }
        let now = Instant::now();
        Ok(Self {
            frames,
            started,
            first: None,
            n: 0,
            hidden: 0,
            last: now,
            began: now,
            cpu: Vec::new(),
            gaps: Vec::new(),
            fps: 0.0,
        })
    }

    /// Draws one frame. Returns false once the results are printed.
    pub fn step(&mut self, view: &mut View) -> Result<bool, Error> {
        let t = Instant::now();
        view.screen
            .write(self.frames[self.n % self.frames.len()].as_bytes());
        let wrote = t.elapsed();
        let cost = view.draw()?;
        if !cost.shown {
            self.hidden += 1;
            if self.hidden > 200 {
                return Err(
                    "the window is hidden or the screen is locked, so nothing can be measured"
                        .into(),
                );
            }
            std::thread::sleep(Duration::from_millis(10));
            return Ok(true);
        }
        let now = Instant::now();
        self.first.get_or_insert_with(|| ms(now - self.started));
        self.n += 1;
        if self.n == WARMUP {
            self.began = now;
        } else if self.n > WARMUP {
            self.cpu.push(wrote + cost.cpu);
            self.gaps.push(now - self.last);
        }
        self.last = now;
        if self.n < WARMUP + FRAMES {
            return Ok(true);
        }
        self.fps = FRAMES as f64 / self.began.elapsed().as_secs_f64();
        let (mut to_present, mut to_gpu) = self.keystrokes(view)?;
        let mbps = self.scroll(view)?;
        let info = view.gpu.adapter.get_info();
        println!(
            "{}",
            json!({
                "gpu": info.name, "backend": format!("{:?}", info.backend), "present": view.present_mode(),
                "window_px": view.window_px(),
                "font": view.screen.painter.borrow().fonts.family(), "first_frame_ms": self.first,
                "fps": (self.fps * 10.0).round() / 10.0, "frame_p95_ms": percentile(&mut self.gaps, 0.95),
                "cpu_ms_p50": percentile(&mut self.cpu, 0.5), "cpu_ms_p95": percentile(&mut self.cpu, 0.95),
                "key_to_present_ms_p50": percentile(&mut to_present, 0.5),
                "key_to_present_ms_p95": percentile(&mut to_present, 0.95),
                "key_to_gpu_done_ms_p50": percentile(&mut to_gpu, 0.5),
                "key_to_gpu_done_ms_p95": percentile(&mut to_gpu, 0.95),
                "scroll_mb_per_s": mbps.round(), "hidden_frames": self.hidden,
            })
        );
        Ok(false)
    }

    /// One character at a time, from arrival to handing the frame over.
    fn keystrokes(&self, view: &mut View) -> Result<(Vec<Duration>, Vec<Duration>), Error> {
        let (mut present, mut gpu) = (Vec::new(), Vec::new());
        view.screen.write(b"\x1b[25;5H");
        for i in 0..KEYS as u64 {
            // Uneven gaps, so keys do not fall in step with the display.
            std::thread::sleep(Duration::from_micros(20_000 + i * 7919 % 16_000));
            let t = Instant::now();
            view.screen
                .write(if i % 2 == 0 { b"x\x08" } else { b"y\x08" });
            if view.draw()?.shown {
                present.push(t.elapsed());
                view.gpu.wait();
                gpu.push(t.elapsed());
            }
        }
        Ok((present, gpu))
    }

    /// Bulk output, drawing a frame every 8 ms of parsing as a live pane would.
    fn scroll(&self, view: &mut View) -> Result<f64, Error> {
        let mut data = String::new();
        for i in 0..200_000 {
            data.push_str(&format!(
                "\x1b[3{}m{i:>7}\x1b[0m compiling module {} of the project, 日本語テスト ok\r\n",
                i % 8,
                i * 7919 % 1000
            ));
        }
        let data = data.as_bytes();
        let (start, mut fed, mut drawn) = (Instant::now(), 0, Instant::now());
        for chunk in data.chunks(65_536).cycle() {
            view.screen.write(chunk);
            fed += chunk.len();
            if drawn.elapsed() > Duration::from_millis(8) {
                view.draw()?;
                drawn = Instant::now();
            }
            if fed >= SCROLL_BYTES {
                break;
            }
        }
        view.draw()?;
        Ok(fed as f64 / 1e6 / start.elapsed().as_secs_f64())
    }
}

/// Full-screen repaints like a busy TUI: 16 colours, borders, CJK, a moving bar.
fn synthetic(cols: u16, rows: u16) -> Vec<String> {
    const WORDS: [&str; 12] = [
        "fn",
        "render",
        "日本語",
        "0x1f",
        "return",
        "—",
        "status:",
        "ok",
        "完了",
        "warning",
        "{",
        "}",
    ];
    let mut seed = 1u32;
    let mut next = move || {
        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (seed >> 16) as usize
    };
    (0..60)
        .map(|_| {
            let mut out = String::from("\x1b[H");
            for y in 0..rows {
                out.push_str(&format!("\x1b[{};1H\x1b[0m│", y + 1));
                let mut x = 1;
                loop {
                    let word = WORDS[next() % WORDS.len()];
                    let width: usize = word
                        .chars()
                        .map(|c| if c > '\u{2fff}' { 2 } else { 1 })
                        .sum();
                    if x + width + 2 > cols as usize {
                        break;
                    }
                    out.push_str(&format!(
                        "\x1b[{}m{word} ",
                        30 + next() % 8 + 60 * (next() % 2)
                    ));
                    x += width + 1;
                }
                out.push_str("\x1b[0m\x1b[K");
            }
            out
        })
        .collect()
}

/// Times real keystrokes through the daemon and the agent, until drawn.
pub struct Echo {
    want: usize,
    sent: Option<Instant>,
    arrived: Option<Instant>,
    next: Instant,
    count: usize,
    missed: usize,
    to_arrival: Vec<Duration>,
    to_drawn: Vec<Duration>,
}

impl Echo {
    pub fn new(want: usize) -> Self {
        Self {
            want,
            sent: None,
            arrived: None,
            // Let the snapshot and size negotiation settle first.
            next: Instant::now() + Duration::from_secs(3),
            count: 0,
            missed: 0,
            to_arrival: Vec::new(),
            to_drawn: Vec::new(),
        }
    }

    pub fn arrived(&mut self) {
        if self.sent.is_some() {
            self.arrived.get_or_insert_with(Instant::now);
        }
    }

    pub fn drawn(&mut self) {
        let (Some(sent), Some(arrived)) = (self.sent, self.arrived) else {
            return;
        };
        self.to_arrival.push(arrived - sent);
        self.to_drawn.push(sent.elapsed());
        self.pause();
    }

    fn pause(&mut self) {
        (self.sent, self.arrived) = (None, None);
        self.next =
            Instant::now() + Duration::from_micros(30_000 + self.count as u64 * 7919 % 16_000);
    }

    /// When to call again, and a key to send now.
    pub fn timer(&mut self, now: Instant) -> (Instant, Option<String>) {
        if now < self.next {
            return (self.next, None);
        }
        if self.sent.is_some() {
            self.missed += 1; // nothing came back within the limit
            self.pause();
            return (self.next, None);
        }
        // Clear the line now and then, so it never wraps.
        if self.count % 41 == 40 {
            self.count += 1;
            self.next = now + Duration::from_millis(200);
            return (self.next, Some("\x15".into()));
        }
        self.count += 1;
        self.sent = Some(Instant::now());
        self.next = now + Duration::from_secs(1);
        (self.next, Some("x".into()))
    }

    pub fn finished(&self) -> bool {
        self.to_drawn.len() + self.missed >= self.want
    }

    pub fn report(mut self) {
        println!(
            "{}",
            json!({
                "keys": self.to_drawn.len(), "missed": self.missed,
                "key_to_output_ms_p50": percentile(&mut self.to_arrival, 0.5),
                "key_to_output_ms_p95": percentile(&mut self.to_arrival, 0.95),
                "key_to_present_ms_p50": percentile(&mut self.to_drawn, 0.5),
                "key_to_present_ms_p95": percentile(&mut self.to_drawn, 0.95),
            })
        );
    }
}

/// Draws a file of terminal output to a PNG, without a window.
pub fn shot(o: &Options, out: &Path) -> Result<(), Error> {
    let data = std::fs::read(o.vt.as_ref().ok_or("--shot needs --vt FILE")?)?;
    // Twice the size, like the high-density displays this is compared on.
    let (size, pixels) = render(&data, o.cols, o.rows, o.font_size * 2.0, o.font.as_deref())?;
    let mut encoder = png::Encoder::new(
        std::io::BufWriter::new(std::fs::File::create(out)?),
        size[0],
        size[1],
    );
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header()?.write_image_data(&pixels)?;
    Ok(())
}

pub fn render(
    data: &[u8],
    cols: u16,
    rows: u16,
    font_px: f32,
    family: Option<&str>,
) -> Result<([u32; 2], Vec<u8>), Error> {
    let fonts = Fonts::new(font_px, family);
    let (cw, ch) = (fonts.cell_w, fonts.cell_h);
    let mut screen = Screen::new(cols, rows, fonts)?;
    screen.write(data);
    screen.paint()?;
    let desc = wgpu::InstanceDescriptor::new_without_display_handle_from_env();
    let (mut gpu, _) = Gpu::new(desc, None).map_err(|e| e.to_string())?;
    let mut grid = Vec::new();
    let mut painter = screen.painter.borrow_mut();
    painter.collect(&mut grid);
    gpu.upload(&mut painter.fonts.uploads);
    let size = [cols as u32 * cw, rows as u32 * ch];
    let bg = painter.background;
    let scene = Scene {
        clear: [bg.r, bg.g, bg.b],
        grid: &grid,
        overlay: &[],
        origin: [0.0; 2],
        clip: [0, 0, size[0], size[1]],
        scroll: 0.0,
    };
    Ok((size, gpu.snapshot(size, &scene).map_err(|e| e.to_string())?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Needs a GPU or a software driver, which some build machines lack.
    #[test]
    fn colours_and_borders_reach_the_right_pixels() {
        let text = "\x1b[41m  \x1b[0m█\r\n\x1b[7m \x1b[0m\x1b[?25l";
        let (size, px) = match render(text.as_bytes(), 4, 2, 26.0, None) {
            Ok(r) => r,
            Err(e) if std::env::var("REQUIRE_GPU").is_ok_and(|v| !v.is_empty()) => panic!("{e}"),
            Err(e) => return eprintln!("skipped, no GPU: {e}"),
        };
        let (cw, ch) = (size[0] / 4, size[1] / 2);
        let at = |col: u32, row: u32| {
            let i = (((row * ch + ch / 2) * size[0] + col * cw + cw / 2) * 4) as usize;
            [px[i], px[i + 1], px[i + 2]]
        };
        assert_eq!(at(0, 0), [0xcc, 0, 0], "red background");
        assert_eq!(at(1, 0), [0xcc, 0, 0], "second cell of the run");
        assert_eq!(
            at(2, 0),
            [0xc9, 0xd1, 0xd9],
            "full block in the text colour"
        );
        assert_eq!(at(3, 0), [0x0d, 0x11, 0x17], "empty cell");
        assert_eq!(at(0, 1), [0xc9, 0xd1, 0xd9], "reverse video");
    }
}
