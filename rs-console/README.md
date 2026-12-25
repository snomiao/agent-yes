# agent-yes native console (prototype)

One native terminal pane for an agent-yes agent: [libghostty-vt] keeps the
terminal state, wgpu draws it (Metal, D3D12, Vulkan or GL), winit provides the
window, keyboard and IME, and the existing `ayrs serve` daemon provides the
agents. Its purpose is to decide, with numbers, whether a native console is
worth building next to the web one. It is not released or installed by `ay`.

```bash
cd rs-console
cargo run --release                  # list the daemon's agents
cargo run --release -- <pid>         # open one
cargo run --release -- <pid> --watch # look only: no typing, no resizing
cargo run --release -- --help
```

Without `--watch`, the window takes part in size negotiation exactly like a web
viewer: the smallest viewer wins.

## Building

| System       | Needs                                             |
| ------------ | ------------------------------------------------- |
| macOS        | Rust 1.96+                                        |
| Linux        | Rust 1.96+, Zig 0.17.x on `PATH`                  |
| Windows MSVC | Rust 1.96+, Zig 0.17.x on `PATH`, the Windows SDK |

The first build downloads the pinned libghostty-vt release and checks its
SHA-256. CI (`rust-console-build.yml`) builds and tests all three.

## Measuring

```bash
agent-yes-console --bench                   # built-in frames, in a real window
agent-yes-console --bench frames.json       # your own: a JSON array of strings
agent-yes-console <pid> --bench-echo 200    # TYPES into that agent, times each key
agent-yes-console --shot out.png --vt file --cols 80 --rows 24   # no window
```

The window must be visible: a hidden window or a locked screen has no frames to
measure. "Present" means the frame was handed to the display; the display's own
delay comes on top and is the same for every app.

### First results

Apple M5 Max, 120 Hz display, 2026-12-25, on a machine busy with other work. The
web side is the console's xterm.js with its WebGL renderer in headless Chromium.

|                                       | Native     | Web (WebGL) |
| ------------------------------------- | ---------- | ----------- |
| Key to frame, real agent, p50         | 0.8 ms     | 1.3 ms      |
| Key to frame, real agent, p95         | 1.1–1.4 ms | 7.5–9.2 ms  |
| Full-screen repaints                  | 120 fps    | 120 fps     |
| Processor time per repaint            | 0.7 ms     | 1.2–1.6 ms  |
| Bulk output while drawing             | ~450 MB/s  | 54–68 MB/s  |
| Memory, one pane (web: whole browser) | 340 MB     | 615 MB      |

At least 137 MB of the native memory is the Metal driver's: a program that only
clears a texture uses that much on this machine.

Windows 11, RTX 4060 Ti, 60 Hz display. The web side is Chrome in a visible
window of similar size. The typing rows are with agent-yes 1.348.5: older
daemons add about 10 ms to every key on Windows, for both sides.

|                               | Native    | Web (WebGL) |
| ----------------------------- | --------- | ----------- |
| Key to frame, real agent, p50 | 2.2 ms    | 3.8 ms      |
| Key to frame, real agent, p95 | 10.0 ms   | 24.5 ms     |
| Processor time per repaint    | 1.3 ms    | 1.9 ms      |
| Bulk output while drawing     | ~150 MB/s | ~50 MB/s    |

On Linux only the native side has been measured, in Docker with software
drawing and without an agent: 310–350 full-screen repaints per second, about
6 ms from output to frame, and 420–490 MB/s of bulk output.

## Design notes

- **Only changed rows are rebuilt.** libghostty-vt marks them. All rows are then
  uploaded together, because that costs less than tracking buffer ranges.
- **No half-drawn frames.** When a program begins a synchronized update (mode
  2026), the finished frame is painted at once and kept until the update ends,
  for at most a second.
- **Query replies are dropped.** The agent's own terminal has already answered;
  a second answer would arrive as typing.
- **Keys are sent one request at a time**, so they cannot overtake each other,
  and are not retried, so they are never typed twice.
- **The token file is read only for a daemon on this machine.** Any other
  address needs an explicit `--token`.

## Not done yet

Selecting and copying text, links, search, images, split panes, the agent list,
screen readers, and rooms (WebRTC). Phones and tablets are not started.

[libghostty-vt]: https://mitchellh.com/writing/libghostty-1-0
