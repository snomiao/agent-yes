const status = document.getElementById("status");
const signin = document.getElementById("signin");
const app = document.getElementById("app");
const list = document.getElementById("endpoint-list");
const usage = document.getElementById("usage");
const secretPanel = document.getElementById("secret-panel");
const secretTitle = document.getElementById("secret-title");
const secretHelp = document.getElementById("secret-help");
const secretValue = document.getElementById("secret-value");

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
  document.getElementById("token-revoke").hidden = !result.configured;
}

document.getElementById("token-create").addEventListener("click", async (event) => {
  if (!confirm("Create a CLI token? This revokes any previous account token.")) return;
  const result = await act(
    event.currentTarget,
    () => request("/token", { method: "POST", body: "{}" }),
    "CLI token created.",
  );
  if (!result) return;
  const warning =
    result.streamsClosed === false
      ? " Warning: some streams using the previous token could not be disconnected yet and may stay connected until they reconnect. Create the token again to retry disconnecting them."
      : "";
  revealSecret(
    "Copy the account token",
    result.token,
    `Set it as AGENT_YES_TOKEN. It is shown once.${warning}`,
  );
  if (warning) setStatus(`CLI token created.${warning}`, true);
  await refreshTokenStatus();
});

document.getElementById("token-revoke").addEventListener("click", async (event) => {
  if (!confirm("Revoke the CLI token? Existing subscribers will fail when they reconnect.")) return;
  const revoked = await act(
    event.currentTarget,
    () => request("/token", { method: "DELETE" }).then(() => true),
    "CLI token revoked.",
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
