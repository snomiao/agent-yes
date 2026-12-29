# Console rendering: web or native

Decision, 2026-12-27: the console stays a web app on every platform. A native
terminal pane was built to test this, measured against the web console, and
found not to be worth its cost. The prototype (libghostty-vt for the terminal
state, wgpu for drawing) stays in
[PR 766](https://github.com/snomiao/agent-yes/pull/766) and is not on `main`.

## Results

Both sides talk to the same daemon and the same agent. "Key to frame" runs from
the key press until the frame with its echo is handed to the display. The
display's own delay comes on top and is the same for both.

|                                    | Native     | Web (WebGL) |
| ---------------------------------- | ---------- | ----------- |
| macOS, key to frame, p50           | 0.8 ms     | 1.3 ms      |
| macOS, key to frame, p95           | 1.1–1.4 ms | 7.5–9.2 ms  |
| macOS, full-screen repaints        | 120 fps    | 120 fps     |
| macOS, bulk output while drawing   | ~450 MB/s  | 54–68 MB/s  |
| macOS, memory (web: whole browser) | 340 MB     | 615 MB      |
| Windows, key to frame, p50         | 2.2 ms     | 3.8 ms      |
| Windows, key to frame, p95         | 10.0 ms    | 24.5 ms     |
| Windows, processor time per frame  | 1.3 ms     | 1.9 ms      |
| Windows, bulk output while drawing | ~150 MB/s  | ~50 MB/s    |

macOS: Apple M5 Max, 120 Hz, headless Chromium, on a machine busy with other
work; the web window was smaller in the typing and memory tests. Windows: RTX
4060 Ti, 60 Hz, Chrome in a visible
window of similar size, the typing rows with agent-yes 1.348.5.
On Linux only the native side was measured, so there is no comparison.

## Why web

- **Typical typing is within 2 ms**, less than one frame at 60 or 120 Hz.
- **Repaints already reach the display's rate**, and 50 MB/s is far more
  than an agent normally prints.
- **Native wins on slow moments** (p95) and memory. That is real, but it does not
  pay for selection and copying, links, search, the agent list, screen readers,
  rooms, and separate phone apps, most of which the web console has or gets
  from the browser.
- Share links and use without installing need the web console in any case.

Look at this again if p95 typing on the web becomes a complaint that cannot be
fixed there, or if agents start to print far more than they do now.

## What made the difference

The large gains came from outside the renderer choice, and both clients got them:

| Change                                   | Effect                                                        |
| ---------------------------------------- | ------------------------------------------------------------- |
| WebGL instead of the DOM renderer (#765) | 23–27 to 120 fps; 38–43 to 2–3 ms of main thread per frame    |
| Output wakes the Windows tail (#765)     | no more waiting for the 50 ms log poll                        |
| Log kept open per viewer (#767)          | about 10 ms less per key on Windows, for web and native alike |

So measure where the time goes before replacing a client. On Windows most of the
typing delay was in the daemon, where no client could have removed it.

## Binary output: not worth building

The daemon sends terminal output as JSON in an event stream, and a room wraps
that in JSON again before encrypting it. Measured 2026-12-29 on Windows:
the same synthetic output replayed as JSON and as raw bytes, in visible Chrome
with the console's own xterm.js and encryption code. Medians of four rounds in
alternating order; every run ended on the same screen.

|                                              | JSON (today) | Binary  |
| -------------------------------------------- | ------------ | ------- |
| Key to screen, local, p50                    | 2.7 ms       | 2.6 ms  |
| Key to screen, WebRTC, p50                   | 1.7 ms       | 1.7 ms  |
| Nonstop full-screen repaints, local          | 13.6 MB/s    | 25 MB/s |
| Bulk scrolling, local                        | 33 MB/s      | 55 MB/s |
| Bytes sent over WebRTC, full-screen repaints | 1.55x raw    | 1.0x    |
| Bytes sent over WebRTC, bulk scrolling       | 1.22x raw    | 1.0x    |

- **Typing does not change.** Per key, decoding the JSON takes the browser
  0.01–0.02 ms and encoding it takes the daemon about 0.001 ms.
- **Heavy output gets faster, but it is already fast enough.** A colorful
  full-screen repaint is about 20 KB, and binary saves roughly 0.6 ms of the
  16.7 ms a frame has at 60 fps.
- **Slow remote links gain the most.** By calculation, not measurement, opening
  an agent over 10 Mbps could be up to about 30 ms quicker.

This used a replay server, not the daemon, and the WebRTC runs connected two
windows on one machine. They show data size and browser work, not network speed.
Look at this again if rooms feel slow on poor connections.

## Windows findings

- **Opening a file can be expensive.** On the test machine an open by the
  unsigned daemon took about 6.4 ms, and the read itself 0.02 ms. The same open
  from Node took 0.9 ms. Antivirus scanning is suspected, not confirmed. Do not
  reopen a file on a path that runs for every key.
- **ConPTY is not the bottleneck**: it echoes a key in about 0.4 ms.
- **Children inherit the daemon's log handles** unless they are made private, and
  then block the next daemon from opening the logs (#769).

## Not measured

- Binary output with the real daemon, or over a real network.
- Typing through a room (WebRTC) rather than a daemon on the same machine.
- The web console on Linux and on phones.
- Japanese and Chinese input methods in the prototype.
