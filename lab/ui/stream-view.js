// Structured human-interactive renderer for NDJSON (`mode: "stream"`) agents.
// Consumes normalized `AyEvent` objects from `GET /api/events/:kw` (SSE) and
// sends messages, interrupts, and permission/question answers over `POST /api/send`.

let stylesInjected = false;

function ensureStyles() {
  if (stylesInjected || typeof document === "undefined") return;
  stylesInjected = true;
  const style = document.createElement("style");
  style.id = "ay-stream-view-styles";
  style.textContent = `
    .ay-sv {
      display: flex;
      flex-direction: column;
      height: 100%;
      width: 100%;
      overflow: hidden;
      background: var(--bg, #0d1117);
      color: var(--fg, #e6edf3);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 13.5px;
      line-height: 1.5;
      position: relative;
    }
    .ay-sv-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-bottom: 1px solid var(--border, rgba(255,255,255,0.1));
      background: var(--bg2, rgba(255,255,255,0.03));
      font-size: 12px;
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .ay-sv-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(88, 166, 255, 0.14);
      color: #58a6ff;
      font-weight: 600;
      font-size: 11px;
      letter-spacing: 0.02em;
    }
    .ay-sv-meta {
      color: var(--muted, #8b949e);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
    }
    .ay-sv-spacer { flex: 1; }
    .ay-sv-btn {
      appearance: none;
      border: 1px solid var(--border, rgba(255,255,255,0.16));
      background: transparent;
      color: var(--fg, #e6edf3);
      border-radius: 6px;
      padding: 3px 9px;
      font-size: 11.5px;
      cursor: pointer;
    }
    .ay-sv-btn:hover { background: rgba(255,255,255,0.08); }
    .ay-sv-btn.danger { border-color: rgba(248,81,73,0.45); color: #f85149; }
    .ay-sv-btn.allow { background: #238636; border-color: #2ea043; color: #fff; font-weight: 600; }
    .ay-sv-btn.allow:hover { background: #2ea043; }
    .ay-sv-btn.deny { background: rgba(248,81,73,0.15); border-color: rgba(248,81,73,0.5); color: #f85149; font-weight: 600; }
    .ay-sv-feed {
      flex: 1;
      overflow-y: auto;
      padding: 14px 16px 24px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .ay-sv-turn {
      display: flex;
      align-items: center;
      gap: 10px;
      color: var(--muted, #8b949e);
      font-size: 11px;
      margin: 4px 0;
      user-select: none;
    }
    .ay-sv-turn::before, .ay-sv-turn::after {
      content: "";
      flex: 1;
      height: 1px;
      background: var(--border, rgba(255,255,255,0.09));
    }
    .ay-sv-user {
      align-self: flex-end;
      max-width: 82%;
      background: rgba(88, 166, 255, 0.16);
      border: 1px solid rgba(88, 166, 255, 0.3);
      border-radius: 12px 12px 3px 12px;
      padding: 8px 12px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .ay-sv-text {
      max-width: 100%;
      white-space: pre-wrap;
      word-break: break-word;
      padding: 2px 0;
    }
    .ay-sv-text pre {
      background: rgba(0, 0, 0, 0.28);
      border: 1px solid var(--border, rgba(255,255,255,0.1));
      border-radius: 8px;
      padding: 10px 12px;
      overflow-x: auto;
      margin: 6px 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      white-space: pre;
    }
    .ay-sv-text code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.92em;
      background: rgba(127,127,127,0.16);
      padding: 1px 4px;
      border-radius: 4px;
    }
    .ay-sv-text pre code { background: transparent; padding: 0; }
    .ay-sv-tool {
      border: 1px solid var(--border, rgba(255,255,255,0.1));
      border-radius: 8px;
      background: rgba(127,127,127,0.05);
      overflow: hidden;
    }
    .ay-sv-tool summary {
      cursor: pointer;
      padding: 6px 10px;
      display: flex;
      align-items: center;
      gap: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      list-style: none;
    }
    .ay-sv-tool summary::-webkit-details-marker { display: none; }
    .ay-sv-tool-name { font-weight: 600; color: #58a6ff; }
    .ay-sv-tool-brief {
      color: var(--muted, #8b949e);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .ay-sv-badge-ok { color: #3fb950; font-weight: 700; }
    .ay-sv-badge-err { color: #f85149; font-weight: 700; }
    .ay-sv-badge-run { color: #d29922; }
    .ay-sv-tool-body {
      border-top: 1px solid var(--border, rgba(255,255,255,0.08));
      padding: 8px 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 280px;
      overflow: auto;
      background: rgba(0,0,0,0.18);
    }
    .ay-sv-prompt {
      border: 1px solid rgba(210, 153, 34, 0.5);
      background: rgba(210, 153, 34, 0.1);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ay-sv-prompt.question {
      border-color: rgba(188, 140, 255, 0.5);
      background: rgba(188, 140, 255, 0.1);
    }
    .ay-sv-prompt-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .ay-sv-err {
      border: 1px solid rgba(248, 81, 73, 0.45);
      background: rgba(248, 81, 73, 0.12);
      color: #ff7b72;
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 12.5px;
      white-space: pre-wrap;
    }
    .ay-sv-end {
      font-size: 11.5px;
      color: var(--muted, #8b949e);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      text-align: center;
      padding: 2px 0;
    }
    .ay-sv-jump {
      position: absolute;
      right: 16px;
      bottom: 68px;
      padding: 5px 11px;
      border-radius: 999px;
      border: 1px solid var(--border, rgba(255,255,255,0.2));
      background: var(--bg2, #161b22);
      color: var(--fg, #e6edf3);
      font-size: 11.5px;
      cursor: pointer;
      display: none;
      box-shadow: 0 4px 12px rgba(0,0,0,0.35);
    }
    .ay-sv-jump.show { display: inline-flex; }
    .ay-sv-composer {
      display: flex;
      align-items: flex-end;
      gap: 8px;
      padding: 8px 12px;
      border-top: 1px solid var(--border, rgba(255,255,255,0.12));
      background: var(--bg2, rgba(255,255,255,0.03));
      flex-shrink: 0;
    }
    .ay-sv-input {
      flex: 1;
      resize: none;
      min-height: 34px;
      max-height: 120px;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(255,255,255,0.16));
      background: var(--bg, #0d1117);
      color: var(--fg, #e6edf3);
      font: inherit;
      font-size: 13px;
      line-height: 1.4;
      outline: none;
    }
    .ay-sv-input:focus {
      border-color: rgba(88, 166, 255, 0.65);
    }
    .ay-sv-send {
      appearance: none;
      border: 1px solid rgba(88, 166, 255, 0.5);
      background: rgba(88, 166, 255, 0.16);
      color: #58a6ff;
      border-radius: 8px;
      padding: 7px 14px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      flex-shrink: 0;
    }
    .ay-sv-send:hover { background: rgba(88, 166, 255, 0.26); }
    .ay-sv-tray {
      flex-shrink: 0;
      border-top: 1px solid var(--border, rgba(255,255,255,0.09));
      background: var(--bg2, rgba(255,255,255,0.025));
      padding: 4px 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: var(--muted, #8b949e);
      display: none;
      flex-direction: column;
      gap: 2px;
    }
    .ay-sv-tray.has-items { display: flex; }
    .ay-sv-tray-hdr {
      display: flex;
      align-items: center;
      justify-content: space-between;
      cursor: pointer;
      user-select: none;
      font-size: 10.5px;
      opacity: 0.85;
    }
    .ay-sv-tray-row {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  `;
  document.head.appendChild(style);
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Minimal safe markdown formatter (fenced code blocks + inline code). */
export function formatRichText(text) {
  const parts = String(text).split(/(```[\s\S]*?```)/g);
  return parts
    .map((part) => {
      if (part.startsWith("```") && part.endsWith("```")) {
        const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\n/, "");
        return `<pre><code>${escapeHtml(inner)}</code></pre>`;
      }
      return escapeHtml(part).replace(/`([^`\n]+)`/g, "<code>$1</code>");
    })
    .join("");
}

function summarizeInput(input) {
  if (input && typeof input === "object") {
    for (const k of ["command", "file_path", "path", "pattern", "query", "url", "description"]) {
      if (typeof input[k] === "string" && input[k]) return input[k];
    }
  }
  try {
    return JSON.stringify(input ?? "");
  } catch {
    return String(input ?? "");
  }
}

function fmtTokens(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
  return String(n);
}

/**
 * Mount the interactive NDJSON stream view inside `container`.
 *
 * @param {HTMLElement} container
 * @param {{
 *   entry: any,
 *   readonly?: boolean,
 *   onSend?: (text: string) => void,
 *   onAnswer?: (reqId: string, choice: string) => void,
 *   onInterrupt?: () => void,
 *   onToggleRaw?: () => void,
 * }} opts
 */
export function mountStreamView(container, opts = {}) {
  ensureStyles();
  const root = document.createElement("div");
  root.className = "ay-sv";

  const bar = document.createElement("div");
  bar.className = "ay-sv-bar";
  const pill = document.createElement("span");
  pill.className = "ay-sv-pill";
  pill.textContent = "NDJSON stream";
  const meta = document.createElement("span");
  meta.className = "ay-sv-meta";
  meta.textContent = opts.entry?.cli || "";
  const costEl = document.createElement("span");
  costEl.className = "ay-sv-meta";
  const spacer = document.createElement("span");
  spacer.className = "ay-sv-spacer";

  bar.append(pill, meta, costEl, spacer);

  if (!opts.readonly && opts.onInterrupt) {
    const intBtn = document.createElement("button");
    intBtn.type = "button";
    intBtn.className = "ay-sv-btn danger";
    intBtn.textContent = "Interrupt";
    intBtn.title = "Send native stream interrupt";
    intBtn.onclick = () => opts.onInterrupt();
    bar.append(intBtn);
  }
  if (opts.onToggleRaw) {
    const rawBtn = document.createElement("button");
    rawBtn.type = "button";
    rawBtn.className = "ay-sv-btn";
    rawBtn.textContent = "Raw terminal";
    rawBtn.title = "Switch to xterm.js raw transcript view";
    rawBtn.onclick = () => opts.onToggleRaw();
    bar.append(rawBtn);
  }

  const feed = document.createElement("div");
  feed.className = "ay-sv-feed";

  const jumpBtn = document.createElement("button");
  jumpBtn.type = "button";
  jumpBtn.className = "ay-sv-jump";
  jumpBtn.textContent = "↓ Latest";

  const tray = document.createElement("div");
  tray.className = "ay-sv-tray";
  const trayHdr = document.createElement("div");
  trayHdr.className = "ay-sv-tray-hdr";
  const trayList = document.createElement("div");
  tray.append(trayHdr, trayList);

  let metaLimit = 3;
  let totalMeta = 0;
  /** @type {Array<{ kind: string, summary: string, count: number }>} */
  const recentMeta = [];

  const renderTray = () => {
    if (totalMeta === 0) {
      tray.classList.remove("has-items");
      return;
    }
    tray.classList.add("has-items");
    const visible = metaLimit === 0 ? [] : recentMeta.slice(-metaLimit);
    trayHdr.textContent =
      metaLimit === 0
        ? `events hidden (${totalMeta} · click to show)`
        : recentMeta.length > visible.length
          ? `events ${visible.length}/${recentMeta.length} (${totalMeta} total · click to cycle)`
          : `events (${totalMeta} · max ${metaLimit} · click to cycle)`;
    trayList.innerHTML = "";
    for (const item of visible) {
      const row = document.createElement("div");
      row.className = "ay-sv-tray-row";
      const suffix = item.count > 1 ? ` (×${item.count})` : "";
      row.textContent = item.summary
        ? `· ${item.kind}: ${item.summary}${suffix}`
        : `· ${item.kind}${suffix}`;
      trayList.append(row);
    }
  };
  trayHdr.onclick = () => {
    metaLimit = metaLimit === 0 ? 3 : metaLimit <= 3 ? 8 : 0;
    renderTray();
  };

  let turnActive = false;
  /** @type {HTMLTextAreaElement | null} */
  let inputEl = null;
  /** @type {HTMLButtonElement | null} */
  let sendBtn = null;

  const syncComposerState = () => {
    if (!inputEl || !sendBtn) return;
    inputEl.placeholder = turnActive
      ? "Type to steer mid-turn… (Enter to steer, Esc to interrupt)"
      : "Type a message, /model <name>, or /effort <level>… (Enter to send)";
    sendBtn.textContent = turnActive ? "Steer" : "Send";
  };

  root.append(bar, feed, tray, jumpBtn);

  if (!opts.readonly && opts.onSend) {
    const form = document.createElement("form");
    form.className = "ay-sv-composer";
    inputEl = document.createElement("textarea");
    inputEl.className = "ay-sv-input";
    inputEl.rows = 1;
    sendBtn = document.createElement("button");
    sendBtn.type = "submit";
    sendBtn.className = "ay-sv-send";
    syncComposerState();

    const grow = () => {
      if (!inputEl) return;
      inputEl.style.height = "auto";
      inputEl.style.height = Math.min(inputEl.scrollHeight, 120) + "px";
    };
    const submit = () => {
      if (!inputEl) return;
      const val = inputEl.value.trim();
      if (!val) return;
      opts.onSend(val);
      inputEl.value = "";
      grow();
      inputEl.focus();
    };
    inputEl.addEventListener("input", grow);
    inputEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && turnActive && opts.onInterrupt) {
        ev.preventDefault();
        opts.onInterrupt();
        return;
      }
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        submit();
      }
    });
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      submit();
    });
    form.append(inputEl, sendBtn);
    root.append(form);
  }

  container.innerHTML = "";
  container.append(root);

  let pinned = true;
  const scrollToBottom = () => {
    feed.scrollTop = feed.scrollHeight;
  };
  feed.addEventListener("scroll", () => {
    const gap = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
    pinned = gap < 48;
    jumpBtn.classList.toggle("show", !pinned);
  });
  jumpBtn.onclick = () => {
    pinned = true;
    jumpBtn.classList.remove("show");
    scrollToBottom();
  };

  /** @type {Map<string, { details: HTMLDetailsElement, badge: HTMLElement, body: HTMLElement }>} */
  const toolCards = new Map();
  /** @type {{ el: HTMLElement, text: string } | null} */
  let activePartial = null;

  const commitPartial = () => {
    activePartial = null;
  };

  function pushEvent(ev) {
    if (!ev || typeof ev !== "object") return;
    const type = ev.type;

    if (type !== "text" || !ev.partial) {
      commitPartial();
    }

    switch (type) {
      case "session": {
        const shortId = String(ev.sessionId || "").slice(0, 12);
        const parts = [opts.entry?.cli, ev.model, shortId ? `#${shortId}` : ""].filter(Boolean);
        meta.textContent = parts.join(" · ");
        break;
      }
      case "turn_start": {
        turnActive = true;
        syncComposerState();
        const div = document.createElement("div");
        div.className = "ay-sv-turn";
        div.textContent = `Turn ${ev.turn ?? ""}`;
        feed.append(div);
        break;
      }
      case "user": {
        const el = document.createElement("div");
        el.className = "ay-sv-user";
        el.textContent = ev.text ?? "";
        feed.append(el);
        break;
      }
      case "text": {
        if (ev.partial) {
          if (!activePartial) {
            const el = document.createElement("div");
            el.className = "ay-sv-text";
            feed.append(el);
            activePartial = { el, text: "" };
          }
          activePartial.text += ev.text ?? "";
          activePartial.el.innerHTML = formatRichText(activePartial.text);
        } else {
          const el = document.createElement("div");
          el.className = "ay-sv-text";
          el.innerHTML = formatRichText(ev.text ?? "");
          feed.append(el);
        }
        break;
      }
      case "tool_call": {
        const details = document.createElement("details");
        details.className = "ay-sv-tool";
        const summary = document.createElement("summary");
        const dot = document.createElement("span");
        dot.className = "ay-sv-badge-run";
        dot.textContent = "●";
        const name = document.createElement("span");
        name.className = "ay-sv-tool-name";
        name.textContent = ev.name || "tool";
        const brief = document.createElement("span");
        brief.className = "ay-sv-tool-brief";
        brief.textContent = summarizeInput(ev.input);
        summary.append(dot, name, brief);

        const body = document.createElement("div");
        body.className = "ay-sv-tool-body";
        body.textContent = "input:\n" + JSON.stringify(ev.input ?? {}, null, 2);

        details.append(summary, body);
        feed.append(details);
        if (ev.id) {
          toolCards.set(ev.id, { details, badge: dot, body });
        }
        break;
      }
      case "tool_result": {
        const card = ev.id ? toolCards.get(ev.id) : null;
        if (card) {
          card.badge.className = ev.ok ? "ay-sv-badge-ok" : "ay-sv-badge-err";
          card.badge.textContent = ev.ok ? "✓" : "✗";
          card.body.textContent +=
            "\n\nresult (" + (ev.ok ? "ok" : "error") + "):\n" + (ev.summary ?? "");
        } else {
          const el = document.createElement("div");
          el.className = "ay-sv-tool-body";
          el.textContent = `${ev.ok ? "✓" : "✗"} ${ev.summary ?? ""}`;
          feed.append(el);
        }
        break;
      }
      case "needs_permission": {
        const box = document.createElement("div");
        box.className = "ay-sv-prompt";
        const title = document.createElement("div");
        title.innerHTML = `<strong>Permission requested:</strong> <code>${escapeHtml(ev.tool || "tool")}</code>`;
        const pre = document.createElement("pre");
        pre.style.margin = "0";
        pre.style.fontSize = "11.5px";
        pre.style.overflowX = "auto";
        pre.textContent = JSON.stringify(ev.input ?? {}, null, 2);
        box.append(title, pre);

        if (!opts.readonly && opts.onAnswer) {
          const actions = document.createElement("div");
          actions.className = "ay-sv-prompt-actions";
          const allowBtn = document.createElement("button");
          allowBtn.type = "button";
          allowBtn.className = "ay-sv-btn allow";
          allowBtn.textContent = "Allow";
          const denyBtn = document.createElement("button");
          denyBtn.type = "button";
          denyBtn.className = "ay-sv-btn deny";
          denyBtn.textContent = "Deny";
          const finish = (choice) => {
            allowBtn.disabled = true;
            denyBtn.disabled = true;
            actions.textContent = choice === "allow" ? "→ Allowed" : "→ Denied";
            opts.onAnswer(ev.reqId, choice);
          };
          allowBtn.onclick = () => finish("allow");
          denyBtn.onclick = () => finish("Denied by user");
          actions.append(allowBtn, denyBtn);
          box.append(actions);
        }
        feed.append(box);
        break;
      }
      case "needs_input": {
        const box = document.createElement("div");
        box.className = "ay-sv-prompt question";
        const title = document.createElement("div");
        title.innerHTML = `<strong>Question:</strong> ${escapeHtml(ev.question || "")}`;
        box.append(title);
        if (!opts.readonly && opts.onAnswer && Array.isArray(ev.options) && ev.options.length) {
          const actions = document.createElement("div");
          actions.className = "ay-sv-prompt-actions";
          for (const opt of ev.options) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "ay-sv-btn";
            btn.textContent = opt;
            btn.onclick = () => {
              actions.textContent = `→ Selected: ${opt}`;
              opts.onAnswer(ev.reqId, opt);
            };
            actions.append(btn);
          }
          box.append(actions);
        }
        feed.append(box);
        break;
      }
      case "turn_end": {
        turnActive = false;
        syncComposerState();
        const parts = ["idle"];
        if (typeof ev.costUsd === "number") {
          costEl.textContent = `$${ev.costUsd.toFixed(4)}`;
          parts.push(`$${ev.costUsd.toFixed(4)}`);
        }
        if (ev.usage) {
          parts.push(
            `${fmtTokens(ev.usage.inputTokens || 0)} in / ${fmtTokens(ev.usage.outputTokens || 0)} out`,
          );
        }
        if (ev.stopReason) parts.push(ev.stopReason);
        const el = document.createElement("div");
        el.className = "ay-sv-end";
        el.textContent = `── ${parts.join(" · ")} ──`;
        feed.append(el);
        break;
      }
      case "error": {
        if (ev.fatal) {
          turnActive = false;
          syncComposerState();
        }
        const el = document.createElement("div");
        el.className = "ay-sv-err";
        el.textContent = `${ev.fatal ? "Fatal error" : "Error"}: ${ev.message ?? ""}`;
        feed.append(el);
        break;
      }
      case "meta": {
        totalMeta += 1;
        const kind = String(ev.kind || "event");
        const summary = String(ev.summary || "");
        const idx = recentMeta.findIndex((m) => m.kind === kind);
        if (idx >= 0) {
          const existing = recentMeta.splice(idx, 1)[0];
          existing.count += 1;
          if (summary) existing.summary = summary;
          recentMeta.push(existing);
        } else {
          recentMeta.push({ kind, summary, count: 1 });
          if (recentMeta.length > 64) recentMeta.shift();
        }
        renderTray();
        break;
      }
    }

    if (pinned) scrollToBottom();
  }

  return {
    pushEvent,
    destroy() {
      toolCards.clear();
      root.remove();
    },
  };
}
