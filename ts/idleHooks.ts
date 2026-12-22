// Session-local, one-shot messages. Both runners speak the same one-request
// JSON-lines protocol. Nothing queued is ever persisted in the project.
export type IdleRequest =
  | { op: "list" }
  | { op: "cancel"; name: string }
  | { op: "set"; name: string; delayMs: number; message: string };
type Hook = Extract<IdleRequest, { op: "set" }>;
export type IdleReply =
  | { ok: false; error: string }
  | { ok: true; hooks: Array<Omit<Hook, "op"> & { remainingMs: number | null }> };
export const idleClients = new Set(["codex", "agy", "claude", "opencode"]);

export function validateIdleRequest(req: IdleRequest, cli: string) {
  if (!idleClients.has(cli)) throw new Error("Unsupported agent for idle messages");
  if (req.op === "list") return;
  if (req.op !== "cancel" && req.op !== "set") throw new Error("Invalid operation");
  if (typeof req.name !== "string" || !/^[a-zA-Z0-9_-]{1,48}$/.test(req.name))
    throw new Error("Expected a hook name of 1–48 letters, digits, underscores or hyphens");
  if (req.op === "cancel") return;
  const { message, delayMs, name } = req;
  if (!Number.isSafeInteger(delayMs) || delayMs < 1 || delayMs > 2592000000)
    throw new Error("Duration must be between 1ms and 30d");
  if (
    typeof message !== "string" ||
    !message.trim() ||
    Buffer.byteLength(message) > 4096 ||
    /[\p{Cc}\u2028\u2029]/u.test(message)
  )
    throw new Error("Expected one line of text up to 4096 bytes without control characters");
  const compact =
    message === "/compact" ||
    ((cli === "claude" || cli === "agy") &&
      message.startsWith("/compact ") &&
      !!message.slice(9).trim());
  if (!compact && /^[!/]/.test(message.trimStart()))
    throw new Error("Only /compact is supported. Inline instructions require Claude or agy.");
  if (name === "all" || compact !== (name === "compact"))
    throw new Error("Reserved hook name (all or compact)");
}

export class IdleHooks {
  private hooks = new Map<string, Hook & { since: number | null }>();
  private working = false;
  private budget = 3;
  private compacted = false;
  constructor(
    readonly agentId: string,
    readonly cli: string,
  ) {}

  request(req: IdleRequest, now = performance.now()): IdleReply {
    validateIdleRequest(req, this.cli);
    if (req.op === "set") {
      if (this.hooks.size >= 8 && !this.hooks.has(req.name))
        throw new Error("Limit of eight idle messages reached");
      if (req.name === "compact" ? this.compacted : !this.budget)
        throw new Error("Idle budget exhausted until the next external submission");
      this.hooks.set(req.name, { ...req, since: this.working ? null : now });
    } else if (req.op === "cancel") {
      if (req.name === "all") this.hooks.clear();
      else if (!this.hooks.delete(req.name)) throw new Error("Unknown idle message");
    }
    return {
      ok: true,
      hooks: Array.from(this.hooks.values(), ({ name, message, delayMs, since }) => ({
        name,
        message,
        delayMs,
        remainingMs:
          since === null || (name === "compact" ? this.compacted : !this.budget)
            ? null
            : Math.max(0, Math.ceil(since + delayMs - now)),
      })),
    };
  }

  // Only an actual external submission renews the budget. Redraws, a
  // maintenance turn, and registering another hook cannot renew it.
  submitted() {
    this.budget = 3;
    this.compacted = false;
    this.observe(true);
  }

  observe(working: boolean, now = performance.now()) {
    if (working === this.working) return;
    this.working = working;
    for (const hook of this.hooks.values()) hook.since = working ? null : now;
  }

  due(now = performance.now()) {
    let first: Hook | undefined;
    let earliest = Infinity;
    for (const hook of this.hooks.values()) {
      if (hook.since === null || (hook.name === "compact" ? this.compacted : !this.budget))
        continue;
      const deadline = hook.since + hook.delayMs;
      if (deadline <= now && deadline < earliest) {
        first = hook;
        earliest = deadline;
      }
    }
    return first;
  }

  // Compare object identity after waiting on the send lock. A cancellation
  // or replacement that raced us must win, even with the same name.
  consume(hook: Hook, now = performance.now()) {
    if (this.due(now) !== hook) return false;
    this.hooks.delete(hook.name);
    if (hook.name === "compact") this.compacted = true;
    else this.budget--;
    this.observe(true);
    return true;
  }
}
