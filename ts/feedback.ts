import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { ownValue } from "./ownEnv.ts";
import { ownFetch } from "./ownFetch.ts";

const MAX_MESSAGE_CHARS = 4000;
const MAX_STDIN_BYTES = 32768;

async function readStdin(
  stdin: AsyncIterable<Buffer | Uint8Array | string> & { destroy?: () => void },
): Promise<string> {
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let content = "";
  for await (const chunk of stdin) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_STDIN_BYTES) {
      stdin.destroy?.();
      throw new Error(`Message exceeds ${MAX_MESSAGE_CHARS} characters`);
    }
    content += decoder.decode(bytes, { stream: true });
    if ([...content.trim()].length > MAX_MESSAGE_CHARS) {
      stdin.destroy?.();
      throw new Error(`Message exceeds ${MAX_MESSAGE_CHARS} characters`);
    }
  }
  content += decoder.decode();
  return content;
}

const help = `Usage: ay feedback [options] <message...|->
       printf 'Example' | ay feedback

Send anonymous feedback. Use - to read stdin until EOF.
Only the trimmed message (1–4000 characters), optional category, package
version and OS platform are sent. Leave identifying details out of the text.

  -c, --category <bug|feature|praise|other>
      --no-meta         Omit version and OS
      --endpoint <url>  Override AGENT_YES_FEEDBACK_URL or https://agent-yes.com/api/feedback
      --dry-run         Print endpoint and payload as JSON without sending
      --json            Print machine-readable results
  -h, --help            Show this help`;

export async function cmdFeedback(args: string[], stdin = process.stdin): Promise<number> {
  let json = args
    .slice(0, args.indexOf("--") < 0 ? args.length : args.indexOf("--"))
    .includes("--json");
  try {
    const { values, positionals } = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      options: {
        category: { type: "string", short: "c" },
        endpoint: { type: "string" },
        "no-meta": { type: "boolean" },
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    json = !!values.json;
    if (values.help) {
      console.log(json ? JSON.stringify({ help }) : help);
      return 0;
    }
    const { category } = values;
    if (category !== undefined && !["bug", "feature", "praise", "other"].includes(category))
      throw new Error("Expected category bug, feature, praise or other");
    const endpoint =
      values.endpoint ?? ownValue("AGENT_YES_FEEDBACK_URL") ?? "https://agent-yes.com/api/feedback";
    if (!/^https?:\/\//i.test(endpoint) || !URL.canParse(endpoint))
      throw new Error("Expected an HTTP or HTTPS endpoint");
    const pipe = !positionals.length || (positionals.length === 1 && positionals[0] === "-");
    const message = (
      pipe
        ? !positionals.length && stdin.isTTY
          ? ""
          : await readStdin(stdin)
        : positionals.join(" ")
    ).trim();
    if (!message) throw new Error("Message cannot be empty.\n" + help);
    if ([...message].length > MAX_MESSAGE_CHARS)
      throw new Error(`Message exceeds ${MAX_MESSAGE_CHARS} characters`);
    const payload = {
      message,
      category,
      ...(values["no-meta"] ? {} : { version: pkg.version, os: process.platform }),
    };
    if (values["dry-run"]) {
      console.log(JSON.stringify({ endpoint, payload }));
      return 0;
    }
    const response = await ownFetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const result = (await response.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
    } | null;
    if (response.status !== 200 || result?.ok !== true)
      throw new Error(
        typeof result?.error === "string"
          ? result.error
          : `Unexpected feedback response (HTTP ${response.status})`,
      );
    console.log(json ? JSON.stringify({ ok: true }) : "Feedback sent. Thank you!");
    return 0;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (json) console.log(JSON.stringify({ ok: false, error }));
    else console.error("ay feedback: " + error);
    return 1;
  }
}
