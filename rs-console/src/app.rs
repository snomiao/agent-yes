//! The window: input, IME, scrolling, and when to draw.

use std::{
    sync::{mpsc::Sender, Arc},
    time::{Duration, Instant},
};

use ghostty_vt::mouse;
use winit::{
    application::ApplicationHandler,
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event::{ElementState, Ime, MouseButton, MouseScrollDelta, WindowEvent},
    event_loop::{ActiveEventLoop, ControlFlow, EventLoop, EventLoopProxy, OwnedDisplayHandle},
    keyboard::{Key, KeyCode, ModifiersState, NamedKey, PhysicalKey},
    window::{Window, WindowId},
};

use crate::{
    bench::{Bench, Echo},
    font::{Fonts, WIDE},
    gpu::{Gpu, Inst, Scene},
    keys::{paste, Keys},
    net::{self, Client},
    screen::{glyph, rect, Screen},
    Error, Options,
};

const BLINK: Duration = Duration::from_millis(530);
const PADDING: f64 = 6.0;

/// The agent to show: connection, pid, and its terminal size if known.
pub type Agent = (Client, u32, Option<(u16, u16)>);

pub fn run(options: Options, agent: Option<Agent>, started: Instant) -> Result<(), Error> {
    let measuring = options.bench || options.bench_echo > 0;
    let mut builder = EventLoop::with_user_event();
    #[cfg(target_os = "macos")]
    if measuring {
        // A benchmark should not take the keyboard away from the user.
        use winit::platform::macos::{ActivationPolicy, EventLoopBuilderExtMacOS};
        builder
            .with_activation_policy(ActivationPolicy::Accessory)
            .with_activate_ignoring_other_apps(false);
    }
    let event_loop = builder.build()?;
    let mut app = App {
        proxy: event_loop.create_proxy(),
        display: event_loop.owned_display_handle(),
        options,
        agent,
        started,
        measuring,
        view: None,
        failed: None,
    };
    event_loop.run_app(&mut app)?;
    app.failed.map_or(Ok(()), Err)
}

struct App {
    options: Options,
    agent: Option<Agent>,
    proxy: EventLoopProxy<net::Event>,
    display: OwnedDisplayHandle,
    started: Instant,
    measuring: bool,
    view: Option<View>,
    failed: Option<Error>,
}

/// What one frame cost.
#[derive(Clone, Copy, Debug, Default)]
pub struct Cost {
    /// Processor time for painting and submitting, without waiting for the display.
    pub cpu: Duration,
    /// The frame reached the display queue.
    pub shown: bool,
}

pub struct View {
    window: Arc<Window>,
    surface: wgpu::Surface<'static>,
    config: wgpu::SurfaceConfiguration,
    pub gpu: Gpu,
    pub screen: Screen,
    grid: Vec<Inst>,
    overlay: Vec<Inst>,

    keys: Keys,
    mods: ModifiersState,
    mouse: mouse::Encoder,
    pointer: PhysicalPosition<f64>,
    button: Option<mouse::Button>,
    wheel: f32,
    preedit: String,
    clipboard: Option<arboard::Clipboard>,

    pub typist: Option<Sender<String>>,
    sizer: Option<net::Sizer>,
    /// The daemon decides the terminal size; without one it follows the window.
    remote: bool,
    title: String,
    trouble: Option<String>,

    font_size: f32,
    scale: f64,
    focused: bool,
    blink_at: Instant,
    ime_at: (u16, u16),

    bench: Option<Bench>,
    echo: Option<Echo>,
}

impl View {
    fn new(app: &mut App, event_loop: &ActiveEventLoop) -> Result<Self, Error> {
        let o = &app.options;
        let attributes = Window::default_attributes()
            .with_title("agent-yes")
            .with_inner_size(LogicalSize::new(1280.0, 800.0))
            .with_active(!app.measuring);
        let window = Arc::new(event_loop.create_window(attributes)?);
        let scale = window.scale_factor();
        // Finding fonts and starting the GPU are the slow parts of startup and
        // do not depend on each other.
        let (px, family) = (o.font_size * scale as f32, o.font.clone());
        let fonts = std::thread::spawn(move || Fonts::new(px, family.as_deref()));
        let desc = wgpu::InstanceDescriptor::new_with_display_handle_from_env(Box::new(
            app.display.clone(),
        ));
        let (gpu, surface) = Gpu::new(desc, Some(window.clone())).map_err(|e| e.to_string())?;
        let surface = surface.ok_or("no surface")?;
        let fonts = fonts.join().map_err(|_| "loading fonts failed")?;

        let caps = surface.get_capabilities(&gpu.adapter);
        let present_mode = match o.present {
            Some(mode) if !caps.present_modes.contains(&mode) => {
                return Err(format!(
                    "{mode:?} is not available here; try {:?}",
                    caps.present_modes
                )
                .into())
            }
            Some(mode) => mode,
            // Mailbox shows the newest frame without tearing or queueing.
            None if caps.present_modes.contains(&wgpu::PresentMode::Mailbox) => {
                wgpu::PresentMode::Mailbox
            }
            None => wgpu::PresentMode::Fifo,
        };
        let size = window.inner_size();
        let mut config = surface
            .get_default_config(&gpu.adapter, size.width.max(1), size.height.max(1))
            .ok_or("this GPU cannot draw to the window")?;
        config.format = gpu.format;
        config.present_mode = present_mode;
        config.desired_maximum_frame_latency = 1;
        surface.configure(&gpu.device, &config);

        let (cell_w, cell_h) = (fonts.cell_w, fonts.cell_h);
        let agent = app.agent.take();
        let (cols, rows) = match &agent {
            Some((_, _, size)) => size.unwrap_or((80, 24)),
            None => (o.cols, o.rows),
        };
        let mut screen = Screen::new(cols, rows, fonts)?;
        screen.term.resize(cols, rows, cell_w, cell_h)?;
        let (mut typist, mut sizer) = (None, None);
        let remote = agent.is_some();
        if let Some((client, pid, _)) = agent {
            let emit = || {
                let proxy = app.proxy.clone();
                move |e| proxy.send_event(e).is_ok()
            };
            net::follow(client.clone(), pid, emit());
            sizer = Some(net::Sizer::start(client.clone(), pid, emit()));
            if !o.watch {
                typist = Some(net::typist(client, pid, emit()));
            }
        }
        if !app.measuring {
            window.set_ime_allowed(!o.watch);
        }
        let bench = if o.bench {
            Some(Bench::new(o, app.started)?)
        } else {
            None
        };
        let view = Self {
            surface,
            config,
            gpu,
            screen,
            grid: Vec::new(),
            overlay: Vec::new(),
            keys: Keys::new()?,
            mods: ModifiersState::empty(),
            mouse: mouse::Encoder::new()?,
            pointer: PhysicalPosition::default(),
            button: None,
            wheel: 0.0,
            preedit: String::new(),
            clipboard: None,
            typist,
            sizer,
            remote,
            title: String::new(),
            trouble: None,
            font_size: o.font_size,
            scale,
            focused: true,
            blink_at: Instant::now() + BLINK,
            ime_at: (u16::MAX, 0),
            bench,
            echo: (o.bench_echo > 0).then(|| Echo::new(o.bench_echo)),
            window,
        };
        view.claim_room(o.watch);
        Ok(view)
    }

    pub fn present_mode(&self) -> String {
        format!("{:?}", self.config.present_mode)
    }

    pub fn window_px(&self) -> [u32; 2] {
        [self.config.width, self.config.height]
    }

    fn padding(&self) -> u32 {
        (PADDING * self.scale).round() as u32
    }

    fn cell(&self) -> (u32, u32) {
        let painter = self.screen.painter.borrow();
        (painter.fonts.cell_w, painter.fonts.cell_h)
    }

    /// Cells that fit in the window.
    fn room(&self) -> (u16, u16) {
        let (cw, ch) = self.cell();
        let fit = |full: u32, cell: u32| {
            (full.saturating_sub(2 * self.padding()) / cell).clamp(1, 500) as u16
        };
        (fit(self.config.width, cw), fit(self.config.height, ch))
    }

    /// Tells the daemon how much we can show, as the web console does. A
    /// watcher makes no claim, so it never changes what the agent sees.
    fn claim_room(&self, watching: bool) {
        if let (Some(sizer), false) = (&self.sizer, watching) {
            let (cols, rows) = self.room();
            sizer.room(cols, rows);
        }
    }

    fn resize_terminal(&mut self, cols: u16, rows: u16) -> Result<(), Error> {
        let (cw, ch) = self.cell();
        self.screen.term.resize(cols, rows, cw, ch)?;
        self.screen.painter.borrow_mut().invalidate();
        self.window.request_redraw();
        Ok(())
    }

    fn set_font(&mut self, points: f32, watching: bool) -> Result<(), Error> {
        self.font_size = points.clamp(6.0, 72.0);
        let px = self.font_size * self.scale as f32;
        self.screen.painter.borrow_mut().fonts.set_size(px);
        self.screen.shift = 0.0;
        let (cols, rows) = if self.remote {
            (self.screen.term.cols()?, self.screen.term.rows()?)
        } else {
            self.room()
        };
        self.claim_room(watching);
        self.resize_terminal(cols, rows)
    }

    fn resized(&mut self, size: PhysicalSize<u32>, watching: bool) -> Result<(), Error> {
        if size.width == 0 || size.height == 0 {
            return Ok(()); // minimised
        }
        (self.config.width, self.config.height) = (size.width, size.height);
        self.surface.configure(&self.gpu.device, &self.config);
        self.claim_room(watching);
        if !self.remote && self.bench.is_none() {
            let (cols, rows) = self.room();
            self.resize_terminal(cols, rows)?;
        }
        self.window.request_redraw();
        Ok(())
    }

    fn send(&mut self, text: String) {
        if let Some(typist) = &self.typist {
            let _ = typist.send(text);
        }
    }

    /// Input the user typed: show the live screen and a solid cursor.
    fn typed(&mut self, text: String) {
        self.screen.scroll_to_bottom();
        self.wake_cursor();
        self.send(text);
        self.window.request_redraw();
    }

    fn wake_cursor(&mut self) {
        self.blink_at = Instant::now() + BLINK;
        self.screen.painter.borrow_mut().cursor_on = true;
    }

    fn update_title(&self) {
        let name = if self.title.is_empty() {
            "agent-yes"
        } else {
            &self.title
        };
        match &self.trouble {
            Some(t) => self.window.set_title(&format!("{name} ({t})")),
            None => self.window.set_title(name),
        }
    }

    /// Text being composed in an IME, drawn over the grid at the cursor.
    fn draw_preedit(&mut self) {
        self.overlay.clear();
        if self.preedit.is_empty() {
            return;
        }
        let mut painter = self.screen.painter.borrow_mut();
        let (cw, ch) = (painter.fonts.cell_w as f32, painter.fonts.cell_h as f32);
        let cells = |c: char| ghostty_vt::unicode::codepoint_width(c).clamp(0, 2) as u16;
        let width: u16 = self.preedit.chars().map(cells).sum();
        let cols = self.screen.term.cols().unwrap_or(80);
        // Keep the whole text in view, as if the line had room for it.
        let mut x = painter.cursor_at.0.min(cols.saturating_sub(width));
        let y = painter.cursor_at.1 as f32 * ch;
        let (bg, fg) = (painter.background, painter.foreground);
        let color = [fg.r, fg.g, fg.b, 255];
        self.overlay.push(rect(
            x as f32 * cw,
            y,
            width as f32 * cw,
            ch,
            [bg.r, bg.g, bg.b, 255],
        ));
        let mut text = String::new();
        for c in self.preedit.chars() {
            text.clear();
            text.push(c);
            let w = cells(c);
            let style = if w == 2 { WIDE } else { 0 };
            let quads = painter.fonts.glyphs(&text, style);
            self.overlay
                .extend(quads.iter().map(|q| glyph(q, x as f32 * cw, y, color)));
            x += w;
        }
        let t = (ch / 14.0).round().max(1.0);
        let left = (x - width) as f32 * cw;
        self.overlay
            .push(rect(left, y + ch - t, width as f32 * cw, t, color));
    }

    /// Paints what changed and hands the frame to the display.
    pub fn draw(&mut self) -> Result<Cost, Error> {
        let start = Instant::now();
        self.screen.painter.borrow_mut().focused = self.focused || self.bench.is_some();
        self.screen.paint()?;
        self.draw_preedit();
        // Composed text can evict glyphs that the rows still point at.
        if std::mem::take(&mut self.screen.painter.borrow_mut().fonts.evicted) {
            self.screen.painter.borrow_mut().invalidate();
            self.screen.paint()?;
            self.draw_preedit();
        }
        {
            let mut painter = self.screen.painter.borrow_mut();
            painter.collect(&mut self.grid);
            self.gpu.upload(&mut painter.fonts.uploads);
        }
        let painted = start.elapsed();

        use wgpu::CurrentSurfaceTexture as Frame;
        let frame = match self.surface.get_current_texture() {
            Frame::Success(frame) => frame,
            Frame::Suboptimal(frame) => {
                // Usable now; the next resize event brings a new configuration.
                frame
            }
            Frame::Outdated => {
                self.surface.configure(&self.gpu.device, &self.config);
                self.window.request_redraw();
                return Ok(Cost {
                    cpu: painted,
                    shown: false,
                });
            }
            Frame::Lost => {
                self.surface = self.gpu.instance.create_surface(self.window.clone())?;
                self.surface.configure(&self.gpu.device, &self.config);
                self.window.request_redraw();
                return Ok(Cost {
                    cpu: painted,
                    shown: false,
                });
            }
            // Hidden or busy: a later event asks for the next frame.
            Frame::Timeout | Frame::Occluded | Frame::Validation => {
                return Ok(Cost {
                    cpu: painted,
                    shown: false,
                })
            }
        };
        let submit = Instant::now();
        let (cw, ch) = self.cell();
        let pad = self.padding();
        let size = [self.config.width, self.config.height];
        let bg = self.screen.painter.borrow().background;
        let (cols, rows) = (
            self.screen.term.cols()? as u32,
            self.screen.term.rows()? as u32,
        );
        self.gpu.draw(
            &frame.texture.create_view(&Default::default()),
            size,
            &Scene {
                clear: [bg.r, bg.g, bg.b],
                grid: &self.grid,
                overlay: &self.overlay,
                origin: [pad as f32; 2],
                clip: [pad, pad, cols * cw, rows * ch],
                scroll: self.screen.shift.round(),
            },
        );
        self.window.pre_present_notify();
        self.gpu.queue.present(frame);
        let cost = Cost {
            cpu: painted + submit.elapsed(),
            shown: true,
        };

        // Where the IME should open its candidate window.
        let at = self.screen.painter.borrow().cursor_at;
        if at != self.ime_at {
            self.ime_at = at;
            let spot = PhysicalPosition::new(pad + at.0 as u32 * cw, pad + at.1 as u32 * ch);
            self.window
                .set_ime_cursor_area(spot, PhysicalSize::new(cw, ch));
        }
        Ok(cost)
    }

    fn key(&mut self, key: &winit::event::KeyEvent, watching: bool) -> Result<(), Error> {
        let pressed = key.state == ElementState::Pressed;
        // The platform's usual shortcut key: Command, or Ctrl+Shift elsewhere.
        let command = if cfg!(target_os = "macos") {
            self.mods.super_key()
        } else {
            self.mods.control_key() && self.mods.shift_key()
        };
        if command && pressed {
            let step = match key.physical_key {
                PhysicalKey::Code(KeyCode::KeyV) => {
                    if self.clipboard.is_none() {
                        self.clipboard = arboard::Clipboard::new().ok();
                    }
                    let text = self.clipboard.as_mut().and_then(|c| c.get_text().ok());
                    if let Some(text) = text.and_then(|t| paste(&self.screen.term, &t)) {
                        self.typed(text);
                    }
                    return Ok(());
                }
                PhysicalKey::Code(KeyCode::Equal) => Some(self.font_size + 1.0),
                PhysicalKey::Code(KeyCode::Minus) => Some(self.font_size - 1.0),
                PhysicalKey::Code(KeyCode::Digit0) => Some(13.0),
                _ => None,
            };
            if let Some(points) = step {
                return self.set_font(points, watching);
            }
        }
        if cfg!(target_os = "macos") && self.mods.super_key() {
            return Ok(()); // an app shortcut, not input for the agent
        }
        if self.mods.shift_key() && pressed {
            let page = self.screen.term.rows()? as f32;
            let rows = match key.logical_key {
                Key::Named(NamedKey::PageUp) => page,
                Key::Named(NamedKey::PageDown) => -page,
                _ => 0.0,
            };
            if rows != 0.0 {
                return self.scroll(rows * self.cell().1 as f32);
            }
        }
        if let Some(text) = self.keys.encode(&self.screen.term, key, self.mods) {
            if pressed {
                self.typed(text);
            } else {
                self.send(text);
            }
        }
        Ok(())
    }

    fn scroll(&mut self, dy: f32) -> Result<(), Error> {
        if self.screen.scroll_px(dy, self.cell().1 as f32)? {
            self.window.request_redraw();
        }
        Ok(())
    }

    fn wheel(&mut self, delta: MouseScrollDelta) -> Result<(), Error> {
        let ch = self.cell().1 as f32;
        let dy = match delta {
            MouseScrollDelta::LineDelta(_, y) => y * 3.0 * ch,
            MouseScrollDelta::PixelDelta(p) => p.y as f32,
        };
        let term = &self.screen.term;
        let tracking = term.is_mouse_tracking()? && !self.mods.shift_key();
        let alternate = term.active_screen()? == ghostty_vt::screen::Screen::Alternate;
        if !tracking && !alternate {
            return self.scroll(dy);
        }
        // Full-screen programs scroll themselves, in whole rows.
        self.wheel += dy;
        let rows = (self.wheel / ch).trunc();
        self.wheel -= rows * ch;
        let up = rows > 0.0;
        for _ in 0..rows.abs() as u32 {
            if tracking {
                let button = if up {
                    mouse::Button::Four
                } else {
                    mouse::Button::Five
                };
                self.report(mouse::Action::Press, Some(button))?;
            } else {
                let application = self.screen.term.mode(ghostty_vt::terminal::Mode::DECCKM)?;
                let (lead, key) = (
                    if application { "\x1bO" } else { "\x1b[" },
                    if up { "A" } else { "B" },
                );
                self.send(format!("{lead}{key}"));
            }
        }
        Ok(())
    }

    /// Reports the mouse to a program that asked for it.
    fn report(
        &mut self,
        action: mouse::Action,
        button: Option<mouse::Button>,
    ) -> Result<(), Error> {
        if self.mods.shift_key() || !self.screen.term.is_mouse_tracking()? {
            return Ok(());
        }
        use ghostty_vt::key::Mods;
        let mut mods = Mods::empty();
        mods.set(Mods::ALT, self.mods.alt_key());
        mods.set(Mods::CTRL, self.mods.control_key());
        let (cell_width, cell_height) = self.cell();
        let pad = self.padding();
        let mut event = mouse::Event::new()?;
        event
            .set_action(action)
            .set_button(button)
            .set_mods(mods)
            .set_position(mouse::Position {
                x: self.pointer.x as f32,
                y: self.pointer.y as f32,
            });
        let mut out = Vec::new();
        self.mouse
            .set_options_from_terminal(&self.screen.term)
            .set_size(mouse::EncoderSize {
                screen_width: self.config.width,
                screen_height: self.config.height,
                cell_width,
                cell_height,
                padding_top: pad,
                padding_left: pad,
                padding_right: 0,
                padding_bottom: 0,
            })
            .set_any_button_pressed(self.button.is_some())
            .set_track_last_cell(true)
            .encode_to_vec(&event, &mut out)?;
        // The API carries text, so coordinates past column 95 need SGR mode,
        // which every current program uses.
        if let Some(text) = String::from_utf8(out).ok().filter(|t| !t.is_empty()) {
            self.send(text);
        }
        Ok(())
    }

    fn network(&mut self, event: net::Event) -> Result<(), Error> {
        match event {
            net::Event::Snapshot(text) => {
                self.screen.term.reset();
                self.screen.shift = 0.0;
                self.output(&text);
            }
            net::Event::Output(text) => self.output(&text),
            net::Event::Size(cols, rows) => self.resize_terminal(cols, rows)?,
            net::Event::Trouble(trouble) => {
                self.trouble = trouble;
                self.update_title();
            }
        }
        Ok(())
    }

    fn output(&mut self, text: &str) {
        if let Some(title) = self.screen.write(text.as_bytes()) {
            self.title = title;
            self.update_title();
        }
        if let Some(echo) = &mut self.echo {
            echo.arrived();
        }
        self.window.request_redraw();
    }

    fn redraw(&mut self) -> Result<bool, Error> {
        if let Some(mut bench) = self.bench.take() {
            let more = bench.step(self)?;
            self.bench = more.then_some(bench);
            self.window.request_redraw();
            return Ok(more);
        }
        let cost = self.draw()?;
        if let (Some(echo), true) = (&mut self.echo, cost.shown) {
            echo.drawn();
        }
        Ok(true)
    }

    fn window_event(&mut self, event: WindowEvent, watching: bool) -> Result<bool, Error> {
        match event {
            WindowEvent::RedrawRequested => return self.redraw(),
            WindowEvent::Resized(size) => self.resized(size, watching)?,
            WindowEvent::ScaleFactorChanged { scale_factor, .. } => {
                self.scale = scale_factor;
                self.set_font(self.font_size, watching)?;
            }
            WindowEvent::Focused(focused) => {
                self.focused = focused;
                self.wake_cursor();
                if self
                    .screen
                    .term
                    .mode(ghostty_vt::terminal::Mode::FOCUS_EVENT)?
                    && !watching
                {
                    self.send(if focused { "\x1b[I" } else { "\x1b[O" }.into());
                }
                self.window.request_redraw();
            }
            WindowEvent::ModifiersChanged(mods) => self.mods = mods.state(),
            // While text is being composed the keys belong to the IME.
            WindowEvent::KeyboardInput {
                event,
                is_synthetic: false,
                ..
            } if self.preedit.is_empty() => {
                self.key(&event, watching)?;
            }
            WindowEvent::Ime(ime) => {
                match ime {
                    Ime::Preedit(text, _) => self.preedit = text,
                    Ime::Commit(text) => {
                        self.preedit.clear();
                        self.typed(text);
                    }
                    Ime::Enabled | Ime::Disabled => self.preedit.clear(),
                }
                self.window.request_redraw();
            }
            WindowEvent::MouseWheel { delta, .. } => self.wheel(delta)?,
            WindowEvent::CursorMoved { position, .. } => {
                self.pointer = position;
                self.report(mouse::Action::Motion, self.button)?;
            }
            WindowEvent::MouseInput { state, button, .. } => {
                let button = match button {
                    MouseButton::Left => mouse::Button::Left,
                    MouseButton::Right => mouse::Button::Right,
                    MouseButton::Middle => mouse::Button::Middle,
                    _ => return Ok(true),
                };
                let pressed = state == ElementState::Pressed;
                self.button = pressed.then_some(button);
                let action = if pressed {
                    mouse::Action::Press
                } else {
                    mouse::Action::Release
                };
                self.report(action, Some(button))?;
            }
            WindowEvent::Occluded(false) => self.window.request_redraw(),
            _ => {}
        }
        Ok(true)
    }

    /// Runs timers and returns when the next one is due.
    fn timers(&mut self) -> Result<Option<Instant>, Error> {
        let now = Instant::now();
        let mut due = self.screen.hold_deadline();
        if due.is_some_and(|t| now >= t) {
            self.window.request_redraw();
            due = None;
        }
        let blinks = self.focused && self.screen.painter.borrow().cursor_blinks;
        if blinks {
            if now >= self.blink_at {
                self.blink_at = now + BLINK;
                let mut painter = self.screen.painter.borrow_mut();
                painter.cursor_on = !painter.cursor_on;
                self.window.request_redraw();
            }
            due = Some(due.map_or(self.blink_at, |t| t.min(self.blink_at)));
        }
        if let Some(echo) = &mut self.echo {
            let (next, key) = echo.timer(now);
            if let Some(key) = key {
                self.send(key);
            }
            due = Some(due.map_or(next, |t| t.min(next)));
        }
        Ok(due)
    }
}

impl App {
    fn check(&mut self, event_loop: &ActiveEventLoop, result: Result<bool, Error>) {
        match result {
            Ok(true) => {}
            Ok(false) => event_loop.exit(),
            Err(e) => {
                self.failed = Some(e);
                event_loop.exit();
            }
        }
    }
}

impl ApplicationHandler<net::Event> for App {
    fn resumed(&mut self, event_loop: &ActiveEventLoop) {
        if self.view.is_some() {
            return;
        }
        let result = View::new(self, event_loop).map(|view| {
            view.window.request_redraw();
            self.view = Some(view);
            true
        });
        self.check(event_loop, result);
    }

    fn user_event(&mut self, event_loop: &ActiveEventLoop, event: net::Event) {
        if let Some(view) = &mut self.view {
            let result = view.network(event).map(|()| true);
            self.check(event_loop, result);
        }
    }

    fn window_event(&mut self, event_loop: &ActiveEventLoop, _: WindowId, event: WindowEvent) {
        if matches!(event, WindowEvent::CloseRequested) {
            return event_loop.exit();
        }
        if let Some(view) = &mut self.view {
            let result = view.window_event(event, self.options.watch);
            self.check(event_loop, result);
        }
    }

    fn about_to_wait(&mut self, event_loop: &ActiveEventLoop) {
        let Some(view) = &mut self.view else { return };
        if view.echo.as_ref().is_some_and(Echo::finished) {
            if let Some(echo) = view.echo.take() {
                echo.report();
            }
            return event_loop.exit();
        }
        match view.timers() {
            Ok(due) => {
                event_loop.set_control_flow(due.map_or(ControlFlow::Wait, ControlFlow::WaitUntil))
            }
            Err(e) => self.check(event_loop, Err(e)),
        }
    }

    fn exiting(&mut self, _: &ActiveEventLoop) {
        self.view = None; // withdraws our size claim
    }
}
