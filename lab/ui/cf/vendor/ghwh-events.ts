// Vendored unchanged in behavior from snomiao/github-webhooks@25e14e7
// (worker/src/events.ts). ghwh 0.2.1 exposes this as `ghwh/events`; replace this
// pinned copy with that public export after the release is available.

/** True when a signature header is the HMAC-SHA256 of the exact body under `secret`. */
export async function verifyGithubSignature(
  secret: string,
  header: string | null,
  body: ArrayBuffer | Uint8Array,
): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, body as BufferSource));
  const want = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  const got = header.slice("sha256=".length).toLowerCase();
  if (got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

type Common = { repo: string; private: boolean; sender: string };
type Item = Common & { number: number; title: string; url: string; author: string };
export type PrEvent = Item & {
  kind: "pr";
  action:
    | "opened"
    | "reopened"
    | "ready_for_review"
    | "converted_to_draft"
    | "closed"
    | "synchronize"
    | "labeled"
    | "unlabeled";
  draft: boolean;
  merged: boolean;
  base: string;
  head: string;
  sha: string;
  label?: string;
};
export type IssueEvent = Item & {
  kind: "issue";
  action: "opened" | "reopened" | "closed" | "labeled" | "unlabeled";
  reason: string;
  label?: string;
};
export type CommentEvent = Item & {
  kind: "comment";
  action: "created";
  on: "issue" | "pr";
  body: string;
  path?: string;
};
export type ReviewEvent = Item & {
  kind: "review";
  action: "submitted";
  state: string;
  body: string;
};
export type CheckEvent = Common & {
  kind: "check";
  action: "completed";
  source: "check_suite" | "workflow_run";
  name: string;
  conclusion: string;
  branch: string;
  sha: string;
  prs: number[];
  url: string;
  author: string;
  trigger?: string;
};
export type PushEvent = Common & {
  kind: "push";
  action: "pushed";
  branch: string;
  sha: string;
  before: string;
  commits: number;
  message: string;
  forced: boolean;
  url: string;
  author: string;
};
export type PingEvent = Common & { kind: "ping"; action: "ping"; hookId: number };
export type HookEvent =
  | PrEvent
  | IssueEvent
  | CommentEvent
  | ReviewEvent
  | CheckEvent
  | PushEvent
  | PingEvent;
export type Kind = HookEvent["kind"];
export const KINDS: Kind[] = ["pr", "issue", "comment", "review", "check", "push", "ping"];

export const GITHUB_EVENTS = [
  "pull_request",
  "issues",
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
  "check_suite",
  "workflow_run",
  "push",
];

const PR_ACTIONS = new Set([
  "opened",
  "reopened",
  "ready_for_review",
  "converted_to_draft",
  "closed",
  "synchronize",
  "labeled",
  "unlabeled",
]);
const ISSUE_ACTIONS = new Set(["opened", "reopened", "closed", "labeled", "unlabeled"]);
const TITLE = 300;
const BODY = 1000;
const str = (value: unknown, max = TITLE) => String(value ?? "").slice(0, max);
const firstLine = (value: unknown) => str(String(value ?? "").split("\n")[0]);

/** Return the fields consumers need, or null for events nobody watches. */
export function summarize(event: string | null, payload: any): HookEvent | null {
  const repository = payload?.repository;
  const repo =
    repository?.full_name ??
    (payload?.organization?.login ? `${payload.organization.login}/*` : undefined);
  if (typeof repo !== "string") return null;
  const common: Common = {
    repo,
    private: repository?.private !== false,
    sender: str(payload.sender?.login),
  };
  const label = payload.label?.name !== undefined ? { label: str(payload.label.name) } : {};
  switch (event) {
    case "ping":
      return {
        kind: "ping",
        action: "ping",
        ...common,
        hookId: Number(payload.hook_id) || 0,
      };
    case "issues": {
      const issue = payload.issue ?? {};
      if (!ISSUE_ACTIONS.has(payload.action) || issue.pull_request) return null;
      return {
        kind: "issue",
        action: payload.action,
        ...common,
        number: Number(issue.number),
        title: str(issue.title),
        url: str(issue.html_url),
        author: str(issue.user?.login),
        reason: str(issue.state_reason),
        ...label,
      };
    }
    case "issue_comment": {
      const issue = payload.issue ?? {};
      const comment = payload.comment ?? {};
      if (payload.action !== "created") return null;
      return {
        kind: "comment",
        action: "created",
        ...common,
        on: issue.pull_request ? "pr" : "issue",
        number: Number(issue.number),
        title: str(issue.title),
        url: str(comment.html_url),
        author: str(comment.user?.login),
        body: str(comment.body, BODY),
      };
    }
    case "pull_request_review_comment": {
      const pull = payload.pull_request ?? {};
      const comment = payload.comment ?? {};
      if (payload.action !== "created") return null;
      return {
        kind: "comment",
        action: "created",
        ...common,
        on: "pr",
        number: Number(pull.number),
        title: str(pull.title),
        url: str(comment.html_url),
        author: str(comment.user?.login),
        body: str(comment.body, BODY),
        path: str(comment.path),
      };
    }
    case "pull_request_review": {
      const pull = payload.pull_request ?? {};
      const review = payload.review ?? {};
      if (payload.action !== "submitted") return null;
      return {
        kind: "review",
        action: "submitted",
        ...common,
        number: Number(pull.number),
        title: str(pull.title),
        url: str(review.html_url),
        author: str(review.user?.login),
        state: str(review.state).toLowerCase(),
        body: str(review.body, BODY),
      };
    }
    case "check_suite": {
      const suite = payload.check_suite ?? {};
      if (payload.action !== "completed") return null;
      const sha = str(suite.head_sha);
      return {
        kind: "check",
        action: "completed",
        ...common,
        source: "check_suite",
        name: str(suite.app?.name),
        conclusion: str(suite.conclusion),
        branch: str(suite.head_branch),
        sha,
        prs: prNumbers(suite.pull_requests),
        url: `https://github.com/${repo}/commit/${sha}/checks`,
        author: str(payload.sender?.login),
      };
    }
    case "workflow_run": {
      const run = payload.workflow_run ?? {};
      if (payload.action !== "completed") return null;
      return {
        kind: "check",
        action: "completed",
        ...common,
        source: "workflow_run",
        name: str(run.name),
        conclusion: str(run.conclusion),
        branch: str(run.head_branch),
        sha: str(run.head_sha),
        prs: prNumbers(run.pull_requests),
        url: str(run.html_url),
        author: str(run.triggering_actor?.login ?? run.actor?.login),
        trigger: str(run.event),
      };
    }
    case "push": {
      const defaultBranch = repository?.default_branch;
      if (!defaultBranch || payload.ref !== `refs/heads/${defaultBranch}` || payload.deleted)
        return null;
      return {
        kind: "push",
        action: "pushed",
        ...common,
        branch: str(defaultBranch),
        sha: str(payload.after),
        before: str(payload.before),
        commits: Array.isArray(payload.commits) ? payload.commits.length : 0,
        message: firstLine(payload.head_commit?.message),
        forced: !!payload.forced,
        url: str(payload.compare),
        author: str(payload.pusher?.name ?? payload.sender?.login),
      };
    }
    case "pull_request": {
      const pull = payload.pull_request ?? {};
      if (!PR_ACTIONS.has(payload.action)) return null;
      return {
        kind: "pr",
        action: payload.action,
        ...common,
        number: Number(pull.number),
        title: str(pull.title),
        url: str(pull.html_url),
        author: str(pull.user?.login),
        draft: !!pull.draft,
        merged: !!pull.merged,
        base: str(pull.base?.ref),
        head: str(pull.head?.label ?? pull.head?.ref),
        sha: str(pull.head?.sha),
        ...label,
      };
    }
  }
  return null;
}

const prNumbers = (list: unknown): number[] =>
  Array.isArray(list) ? list.map((pull: any) => Number(pull?.number)).filter(Number.isFinite) : [];

export function isClassic(event: HookEvent): boolean {
  if (event.kind === "ping") return true;
  if (event.kind === "pr")
    return ["opened", "reopened", "ready_for_review", "converted_to_draft", "closed"].includes(
      event.action,
    );
  if (event.kind === "issue") return ["opened", "reopened", "closed"].includes(event.action);
  return false;
}

export const isPublic = (event: HookEvent) => (event as { private?: boolean }).private === false;

export type Filter = { repos?: string[]; kinds?: string[]; actions?: string[] };

export function matches(filter: Filter, event: HookEvent): boolean {
  const kinds = filter.kinds?.length ? filter.kinds : null;
  if (kinds ? !kinds.includes(event.kind) : event.kind === "ping") return false;
  if (filter.actions?.length && !filter.actions.includes(event.action)) return false;
  if (filter.repos?.length) {
    const repo = event.repo.toLowerCase();
    const ok = filter.repos.some((candidate) => {
      const want = candidate.toLowerCase();
      return want.endsWith("/*") ? repo.startsWith(want.slice(0, -1)) : want === repo;
    });
    if (!ok) return false;
  }
  return true;
}
