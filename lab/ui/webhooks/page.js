const status = document.getElementById("status");
const signin = document.getElementById("signin");
const app = document.getElementById("app");
const list = document.getElementById("endpoint-list");
const usage = document.getElementById("usage");
const secretPanel = document.getElementById("secret-panel");
const secretTitle = document.getElementById("secret-title");
const secretHelp = document.getElementById("secret-help");
const secretValue = document.getElementById("secret-value");
const tokenList = document.getElementById("token-list");
const tokenUsage = document.getElementById("token-usage");

function setStatus(message, error = false) {
  status.textContent = message || "";
  status.classList.toggle("error", error);
}

async function request(path, options = {}) {
  const response = await fetch("/api/webhooks" + path, {
    credentials: "same-origin",
    cache: "no-store",
    ...options,
    headers: options.body
      ? { "Content-Type": "application/json", ...options.headers }
      : options.headers,
  });
  const body = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(body?.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return body;
}

function revealSecret(title, value, help = "It is shown once and cannot be recovered.") {
  secretTitle.textContent = title;
  secretHelp.textContent = help;
  secretValue.textContent = value;
  secretPanel.hidden = false;
  secretPanel.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function copy(value, button) {
  await navigator.clipboard.writeText(value);
  const old = button.textContent;
  button.textContent = "Copied";
  setTimeout(() => (button.textContent = old), 1_200);
}

document
  .getElementById("secret-copy")
  .addEventListener("click", () =>
    copy(secretValue.textContent, document.getElementById("secret-copy")),
  );

async function refresh() {
  setStatus("Loading webhooks…");
  try {
    const data = await request("");
    signin.hidden = true;
    app.hidden = false;
    render(data);
    await refreshTokenStatus();
    setStatus("");
  } catch (error) {
    if (error.status === 401) {
      signin.hidden = false;
      app.hidden = true;
      setStatus("");
    } else setStatus(error.message, true);
  }
}

function render(data) {
  const limits = data.usage.limits;
  usage.textContent = `${data.usage.endpoints}/${limits.maxEndpoints} endpoints · ${data.usage.eventsToday}/${limits.maxEventsPerDay} events today · ${limits.retentionDays} day retention`;
  list.replaceChildren();
  if (!data.endpoints.length) {
    const empty = document.createElement("div");
    empty.className = "panel";
    empty.textContent = "No endpoints yet. Create one above to get its URL and one-time secret.";
    list.append(empty);
    return;
  }
  for (const endpoint of data.endpoints) list.append(endpointCard(endpoint));
}

function endpointCard(endpoint) {
  const node = document
    .getElementById("endpoint-template")
    .content.firstElementChild.cloneNode(true);
  node.querySelector(".kind").textContent = endpoint.kind;
  node.querySelector("h3").textContent = endpoint.name;
  node.querySelector(".meta").textContent =
    `${endpoint.id}${endpoint.repo ? ` · ${endpoint.repo}` : ""} · ${endpoint.eventsToday} events today`;
  node.querySelector(".url").textContent = endpoint.url;
  node.querySelector(".signature-hint").textContent =
    endpoint.kind === "github"
      ? "GitHub signs the exact request body with X-Hub-Signature-256."
      : "Sign the exact body with HMAC-SHA256 and send X-Signature-256: sha256=<64 lowercase hex>; X-Agent-Yes-Event optionally names the action.";
  node
    .querySelector(".copy-url")
    .addEventListener("click", (event) => copy(endpoint.url, event.currentTarget));
  node.querySelector(".test").addEventListener("click", async (event) => {
    await act(
      event.currentTarget,
      () => request(`/${endpoint.id}/test`, { method: "POST", body: "{}" }),
      "Test event stored.",
    );
    await refresh();
  });
  node.querySelector(".rotate").addEventListener("click", async (event) => {
    if (
      !confirm(
        "Rotate this secret? The previous secret remains valid briefly for in-flight deliveries.",
      )
    )
      return;
    const result = await act(
      event.currentTarget,
      () => request(`/${endpoint.id}/rotate`, { method: "POST", body: "{}" }),
      "Secret rotated.",
    );
    if (result)
      revealSecret(
        "Copy the new endpoint secret",
        result.secret,
        `The previous secret works until ${new Date(result.previousSecretValidUntil).toLocaleString()}.`,
      );
  });
  node.querySelector(".remove").addEventListener("click", async (event) => {
    if (!confirm(`Delete “${endpoint.name}”? Subscribers will be disconnected.`)) return;
    // `act` yields null on failure (e.g. a 502 when streams could not be closed): keep the
    // warning and the endpoint visible so the delete can be retried.
    const deleted = await act(
      event.currentTarget,
      () => request(`/${endpoint.id}`, { method: "DELETE" }).then(() => true),
      "Endpoint deleted.",
    );
    if (deleted) await refresh();
  });
  node.querySelector(".menu-edit").addEventListener("click", async (event) => {
    const name = prompt("Endpoint name", endpoint.name);
    if (name == null) return;
    const repo = prompt("Repository (owner/name), or empty for any", endpoint.repo || "");
    if (repo == null) return;
    await act(
      event.currentTarget,
      () =>
        request(`/${endpoint.id}`, {
          method: "PATCH",
          body: JSON.stringify({ name, repo: repo || null }),
        }),
      "Endpoint updated.",
    );
    await refresh();
  });
  node.querySelector(".log").addEventListener("click", async (event) => {
    const output = node.querySelector(".log-output");
    const result = await act(event.currentTarget, () => request(`/${endpoint.id}/log?limit=20`));
    if (!result) return;
    output.hidden = false;
    output.textContent = result.events.length
      ? result.events
          .map(
            (row) =>
              `${row.seq}  ${new Date(row.receivedAt).toLocaleString()}  ${JSON.stringify(row.event)}`,
          )
          .join("\n")
      : "No deliveries yet.";
  });
  return node;
}

async function act(button, run, success) {
  button.disabled = true;
  try {
    const result = await run();
    if (success) setStatus(success);
    return result;
  } catch (error) {
    setStatus(error.message, true);
    return null;
  } finally {
    button.disabled = false;
  }
}

document.getElementById("create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = new FormData(form);
  const submit = form.querySelector("button[type=submit]");
  const result = await act(
    submit,
    () =>
      request("", {
        method: "POST",
        body: JSON.stringify({
          kind: values.get("kind"),
          name: values.get("name"),
          repo: values.get("repo") || null,
        }),
      }),
    "Endpoint created.",
  );
  if (!result) return;
  revealSecret("Copy the endpoint secret", result.secret);
  form.reset();
  await refresh();
});

async function refreshTokenStatus() {
  const result = await request("/token");
  tokenUsage.textContent = `${result.tokens.length}/${result.limit} tokens`;
  document.getElementById("token-revoke-all").hidden = !result.tokens.length;
  tokenList.replaceChildren();
  if (!result.tokens.length) {
    const empty = document.createElement("div");
    empty.className = "panel token-empty";
    empty.textContent = "No CLI tokens yet. Create one for each machine that runs account routes.";
    tokenList.append(empty);
    return;
  }
  for (const token of result.tokens) tokenList.append(tokenCard(token));
}

function tokenCard(token) {
  const node = document.getElementById("token-template").content.firstElementChild.cloneNode(true);
  node.querySelector(".token-name").textContent = token.name;
  const created = new Date(token.createdAt).toLocaleString();
  const lastUsed = token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleString() : "never";
  // A token with revokedAt no longer authenticates, but some of its live streams
  // could not be closed yet: revoking it again retries closing them.
  const pending = token.revokedAt != null;
  node.querySelector(".token-meta").textContent =
    `${token.id} · created ${created} · last used ${lastUsed}` +
    (token.current ? " · current" : "") +
    (pending ? " · revoked, but some live streams are still open" : "");
  const revoke = node.querySelector(".token-revoke");
  if (pending) revoke.textContent = "Retry revoke";
  revoke.addEventListener("click", async (event) => {
    if (
      !pending &&
      !confirm(`Revoke “${token.name}”? Only that machine's subscribers are disconnected.`)
    )
      return;
    await act(
      event.currentTarget,
      () => request(`/token/${encodeURIComponent(token.id)}`, { method: "DELETE" }),
      "CLI token revoked.",
    );
    // Refresh either way. After a 502 (streams not all closed) `act` keeps the error in
    // the status line and the refreshed card comes back as "Retry revoke".
    await refreshTokenStatus().catch(() => undefined);
  });
  return node;
}

document.getElementById("token-create-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const name = new FormData(form).get("name");
  const result = await act(
    document.getElementById("token-create"),
    () => request("/token", { method: "POST", body: JSON.stringify({ name }) }),
    "CLI token created.",
  );
  if (!result) return;
  revealSecret(
    "Copy the account token",
    result.token,
    "Pipe it to ay my login (preferred), or set AGENT_YES_TOKEN. It is shown once.",
  );
  form.reset();
  await refreshTokenStatus();
});

document.getElementById("token-revoke-all").addEventListener("click", async (event) => {
  if (!confirm("Revoke every CLI token? All machines' subscribers will be disconnected.")) return;
  // `act` yields null on failure (a 502 when streams could not all be closed): keep the
  // warning and the button visible so the revocation can be retried.
  const revoked = await act(
    event.currentTarget,
    () => request("/token", { method: "DELETE" }).then(() => true),
    "All CLI tokens revoked.",
  );
  if (revoked) await refreshTokenStatus();
});

window.addEventListener("ay-auth-changed", () => {
  // A one-time secret belongs to the account that created it: never show it to the next one.
  secretValue.textContent = "";
  secretHelp.textContent = "";
  secretPanel.hidden = true;
  return refresh();
});
refresh();
