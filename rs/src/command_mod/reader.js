// Runs inside the selected local rech session. The only navigation is from a
// pristine blank to the session index or a canonical existing-session route.
export default async (page) => {
  const id = __SESSION__;
  const expected = "https://claude.ai/code" + (id ? "/" + id : "");
  const path = (url) => url.split(/[?#]/, 1)[0].replace(/\/$/, "");
  const error = (code) => ({ ok: false, error: code });
  const pages = () =>
    page
      .context()
      .pages()
      .filter((p) => !p.isClosed());
  const matching = () => pages().filter((p) => path(p.url()) === expected);
  if (matching().length > 1) return error("ambiguous_tab");
  let target = matching()[0];
  if (!target) {
    if (
      pages().length !== 1 ||
      page.url() !== "about:blank" ||
      !(await page.evaluate(() => !window.opener && !document.body?.hasChildNodes())) ||
      page.url() !== "about:blank" ||
      pages().length !== 1
    )
      return error("wrong_session");
    try {
      await page.goto(expected, { waitUntil: "domcontentloaded", timeout: 20000 });
    } catch {
      return error("navigation_failed");
    }
    target = page;
  }
  if (/^https:\/\/claude\.ai\/(?:login|auth)(?:[/?#]|$)/.test(target.url())) return error("login");
  if (path(target.url()) !== expected) return error("wrong_session");
  if (matching().length !== 1) return error("ambiguous_tab");

  const result = await target.evaluate(
    async ({ id, expected }) => {
      const fail = (error) => ({ ok: false, error });
      const same = () =>
        location.origin === "https://claude.ai" &&
        location.origin + location.pathname.replace(/\/$/, "") === expected;
      const visible = (e, allowContents = false) =>
        !!e &&
        e.isConnected &&
        (e.getClientRects().length > 0 ||
          (allowContents && getComputedStyle(e).display === "contents")) &&
        !e.closest('[hidden],[inert],[aria-hidden="true"],.sr-only,details:not([open])') &&
        getComputedStyle(e).visibility === "visible";
      const find = (root, sel) => [...root.querySelectorAll(sel)].filter((e) => visible(e));
      const sessionId = (a) =>
        a.href?.match(
          /^https:\/\/claude\.ai\/code\/((?:session_|cse_)[A-Za-z0-9][A-Za-z0-9_-]{0,127})\/?(?:[?#].*)?$/,
        )?.[1];
      const msgs =
        '[data-message-author-role],[data-message-role],[data-testid="assistant-message"],[data-testid="user-message"],[data-role="assistant"],[data-role="user"],.font-claude-response';
      const excluded =
        '[data-message-author-role="user"],[data-message-role="user"],[data-role=user],[data-testid="user-message"],[data-message-author-role=tool],[data-message-role=tool],[data-role=tool],[data-testid*="tool-"],[data-testid*="thinking"],[data-testid*="reasoning"],[data-tool-call],[data-tool-result],[data-thinking],aside,nav,[role=dialog]';
      const assistant =
        '[data-message-author-role="assistant"],[data-message-role="assistant"],[data-role="assistant"],[data-testid="assistant-message"],.font-claude-response';
      const content =
        '[data-testid="message-content"],[data-testid="assistant-message-content"],[data-message-content],.standard-markdown,.markdown-body,.markdown';
      const statusNode =
        '[data-session-status],[data-testid="session-status"],[data-testid="status-badge"],[role="status"]';
      // Only explicit UI signals contribute status. Never infer state from prose,
      // from the text of a title, or from an absent Stop button.
      function state(root, session = false) {
        const signals = new Set();
        function add(raw) {
          const s = raw?.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
          if (
            /^(needs? input|awaiting input|waiting for input|waiting for approval|requires approval|permission required|needs attention|requires input)$/.test(
              s,
            )
          )
            signals.add("needs_input");
          if (
            /^(working|running|streaming|in progress|generating|starting|queued|processing)$/.test(
              s,
            )
          )
            signals.add("working");
          if (/^(idle|complete|completed|finished|done|ready|stopped)$/.test(s))
            signals.add("idle");
        }
        function readStatus(el) {
          add(el.dataset.sessionStatus);
          add(el.dataset.status);
          add(el.dataset.state);
          if (el.matches(statusNode)) {
            add(el.getAttribute("aria-label"));
            add(el.innerText);
          }
        }
        readStatus(root);
        for (const el of find(
          root,
          statusNode +
            ', [aria-label="Working" i],[aria-label="Needs input" i],[aria-label="Idle" i],[aria-label="Completed" i]',
        )) {
          if (el.closest(msgs) || (session && el.closest('nav,aside,[data-testid="session-list"]')))
            continue;
          readStatus(el);
          add(el.getAttribute("aria-label"));
        }
        if (session) {
          const control = (sel) =>
            find(root, sel).some(
              (e) =>
                !e.closest(msgs + ",nav,aside") && !e.matches(":disabled,[aria-disabled=true]"),
            );
          if (
            control(
              '[data-testid="permission-request"],[data-testid="input-required"],[data-testid="approval-request"],[data-testid="ask-user-question"],button[aria-label="Allow once" i]',
            )
          )
            signals.add("needs_input");
          if (
            control(
              'button[data-testid="stop-button"],button[aria-label="Stop" i],button[aria-label="Stop response" i],button[aria-label="Stop generating" i],button[aria-label="Stop Claude" i]',
            ) ||
            find(root, assistant).some(
              (e) =>
                !e.closest(excluded) && e.matches("[data-is-streaming=true],[data-streaming=true]"),
            )
          )
            signals.add("working");
        }
        if (signals.has("needs_input")) return "needs_input";
        return signals.size === 1 ? [...signals][0] : "unknown";
      }

      // Read the rendered text while leaving the DOM, selection, scroll and
      // clipboard alone. Drop controls, hidden blocks and tool output entirely.
      function textOf(root, omit, { reply = false } = {}) {
        let out = "";
        const br = () => {
          if (out && !out.endsWith("\n")) out += "\n";
        };
        function walk(node, pre = false) {
          if (node.nodeType === Node.TEXT_NODE) {
            const s = node.data.replace(/\r\n?/g, "\n");
            out += pre ? s : s.replace(/[\t\n ]+/g, " ");
            return;
          }
          if (
            node.nodeType !== Node.ELEMENT_NODE ||
            !visible(node, reply && node !== root) ||
            node.matches(
              "script,style,svg,button,[role=button],textarea,input,select,time,template," + omit,
            )
          )
            return;
          if (node.tagName === "BR") {
            out += "\n";
            return;
          }
          // A display:contents wrapper has no box and introduces no line break.
          const style = getComputedStyle(node);
          const block =
            style.display !== "contents" &&
            /^(P|DIV|PRE|BLOCKQUOTE|LI|H[1-6]|SECTION|TR)$/.test(node.tagName);
          if (block) br();
          const literal = pre || node.tagName === "PRE" || style.whiteSpace.startsWith("pre");
          for (const child of node.childNodes) walk(child, literal);
          if (block) br();
        }
        walk(root);
        return out.trim();
      }
      function list() {
        const rows = new Map();
        const links = find(document, "a[href]").filter(
          (a) =>
            !a.closest(
              msgs +
                ',article[data-message-id],pre,code,[role=dialog],.markdown,.standard-markdown,[data-testid="message-content"]',
            ),
        );
        for (const link of links) {
          const sid = sessionId(link);
          if (!sid) continue;
          const row =
            link.closest(
              '[data-session-id],[data-testid="session-row"],[data-testid="session-item"],li,[role=listitem]',
            ) || link;
          if (row.dataset.sessionId && row.dataset.sessionId !== sid)
            return fail("conflicting_sessions");
          if (
            row !== link &&
            find(row, "a[href]").some((a) => sessionId(a) && sessionId(a) !== sid)
          )
            return fail("conflicting_sessions");
          const titleEl = find(
            row,
            '[data-testid="session-title"],[data-session-title],[data-testid="session-name"]',
          )[0];
          const raw = titleEl
            ? textOf(titleEl, statusNode)
            : link.getAttribute("title") ||
              textOf(link, statusNode + ",[data-testid=timestamp]") ||
              link.getAttribute("aria-label") ||
              "";
          const title = raw.replace(/\s+/g, " ").trim();
          if (!title) return fail("not_ready");
          const status = state(row);
          const existing = rows.get(sid);
          if (
            existing &&
            (existing.title !== title ||
              (existing.status !== "unknown" && status !== "unknown" && existing.status !== status))
          )
            return fail("conflicting_sessions");
          if (!existing || status !== "unknown") rows.set(sid, { id: sid, title, status });
        }
        if (
          !rows.size &&
          !find(
            document,
            '[data-testid="empty-sessions"],[data-testid="session-list-empty"],[data-testid="session-list"][data-empty=true]',
          ).length
        )
          return fail("not_ready");
        return { ok: true, sessions: [...rows.values()] };
      }
      let lastIdentity;
      function tail() {
        const active = find(
          document,
          'nav a[aria-current="page"],aside a[aria-current="page"],[data-testid="session-list"] a[aria-current=true]',
        );
        if (active.some((a) => sessionId(a) && sessionId(a) !== id)) return fail("wrong_session");
        const roots = find(document, "main,[role=main]").filter(
          (el) => !el.parentElement?.closest("main,[role=main]"),
        );
        if (roots.length > 1) return fail("ambiguous_reply");
        const main = roots[0];
        if (!main) return fail("not_ready");
        const markers = [main, ...find(main, "[data-session-id]")].filter(
          (el) => !el.closest("nav,aside,a," + msgs),
        );
        const container = main.parentElement?.closest("[data-session-id]");
        if (container) markers.push(container);
        if (markers.some((el) => el.hasAttribute("data-session-id") && el.dataset.sessionId !== id))
          return fail("wrong_session");
        const replies = find(main, assistant).filter(
          (node) => !node.closest(excluded) && !node.parentElement?.closest(assistant),
        );
        if (!replies.length) return fail("no_reply");
        const last = replies.at(-1);
        const messageId = last.dataset.messageId;
        if (messageId && replies.filter((e) => e.dataset.messageId === messageId).length !== 1)
          return fail("ambiguous_reply");
        lastIdentity = messageId || last;
        const blocks = find(last, content).filter(
          (node) => !node.closest(excluded) && !node.parentElement?.closest(content),
        );
        const parts = blocks.length && !last.matches(content) ? blocks : [last];
        const text = parts
          .map((el) =>
            textOf(
              el,
              excluded +
                ",[data-testid=message-actions],[data-testid=message-footer],[data-testid=message-header],[role=status]",
              { reply: true },
            ),
          )
          .filter(Boolean)
          .join("\n");
        if (!text) return fail("no_reply");
        return { ok: true, id, status: state(main, true), text };
      }
      const until = Date.now() + 7500;
      let previous;
      while (true) {
        if (!same()) return fail("wrong_session");
        if (
          find(document, 'input[type=password],[data-testid=login-button],form[action*="/login"]')
            .length
        )
          return fail("login");
        if (
          find(
            document,
            '[data-testid="session-not-found"],[data-testid="not-found"],[data-testid="access-denied"]',
          ).length
        )
          return fail("not_found");
        const data =
          document.readyState === "loading" ||
          find(document, "main[aria-busy=true],[data-testid=session-list][aria-busy=true]").length
            ? fail("not_ready")
            : id
              ? tail()
              : list();
        if (!same()) return fail("wrong_session");
        if (data.ok) {
          if (JSON.stringify(data).length > 512 * 1024) return fail("too_large");
          // Compare identities, not the text of a response being streamed.
          const identity = id ? lastIdentity : JSON.stringify(data.sessions.map((r) => r.id));
          if (identity === previous) return data;
          previous = identity;
        } else {
          if (!["not_ready", "no_reply"].includes(data.error)) return data;
          previous = null;
        }
        if (Date.now() >= until) return data.ok ? fail("not_ready") : data;
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    },
    { id, expected },
  );
  if (path(target.url()) !== expected) return error("wrong_session");
  if (matching().length !== 1) return error("ambiguous_tab");
  return result;
};
