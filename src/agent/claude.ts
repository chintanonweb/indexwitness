import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";

const execFileAsync = promisify(execFile);

export interface ClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** Total input tokens as Sentry expects them (cached tokens included). */
  totalInputTokens: number;
  costUsd: number;
}

export interface ClaudeResult {
  text: string;
  requestedModel: string;
  responseModel: string;
  usage: ClaudeUsage;
  billedCostUsd: number;
  durationMs: number;
  wallMs: number;
  responseId?: string;
}

export class ClaudeCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCliError";
  }
}

interface CliModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  costUSD?: number;
}

interface CliResult {
  result?: string;
  modelUsage?: Record<string, CliModelUsage>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  total_cost_usd?: number;
  duration_ms?: number;
  duration_api_ms?: number;
  session_id?: string;
  is_error?: boolean;
}

export function getRequestedModel(): { alias: string; canonical: string } {
  const alias = process.env.CLAUDE_MODEL || "sonnet";
  const canonical =
    alias === "sonnet"
      ? "claude-sonnet-5"
      : alias === "haiku"
        ? "claude-haiku-4-5"
        : alias === "opus"
          ? "claude-opus-5"
          : alias;
  return { alias, canonical };
}

export async function callClaude(systemPrompt: string, userPrompt: string): Promise<ClaudeResult> {
  const { alias, canonical } = getRequestedModel();
  const args = [
    "-p",
    userPrompt,
    "--output-format",
    "json",
    "--system-prompt",
    systemPrompt,
    "--model",
    alias,
    "--tools",
    "",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--no-session-persistence",
    "--disable-slash-commands",
  ];

  const t0 = performance.now();
  let stdout: string;
  try {
    const res = await execFileAsync("claude", args, {
      cwd: os.tmpdir(),
      maxBuffer: 16 * 1024 * 1024,
      timeout: 180_000,
      env: { ...process.env },
    });
    stdout = res.stdout;
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
    if (e.killed) throw new ClaudeCliError("Claude CLI timed out after 180s.");
    let detail = e.stderr?.slice(-400) || e.message || "unknown error";
    try {
      const parsed = JSON.parse(e.stdout || "") as CliResult;
      if (parsed.is_error) detail = `Claude CLI returned an error result (${parsed.result ?? "no detail"})`;
    } catch {
      // keep stderr detail
    }
    throw new ClaudeCliError(`Claude CLI failed: ${detail}`);
  }
  const wallMs = Math.round(performance.now() - t0);

  let parsed: CliResult;
  try {
    parsed = JSON.parse(stdout) as CliResult;
  } catch {
    throw new ClaudeCliError(`Claude CLI did not return JSON: ${stdout.slice(0, 200)}`);
  }
  if (parsed.is_error) {
    throw new ClaudeCliError(`Claude CLI error: ${parsed.result ?? "unknown"}`);
  }

  const usage = parsed.usage ?? {};
  const entries = Object.entries(parsed.modelUsage ?? {});
  const main =
    entries.find(([, u]) => (u.outputTokens ?? 0) === (usage.output_tokens ?? -1)) ??
    entries.sort((a, b) => (b[1].inputTokens ?? 0) + (b[1].outputTokens ?? 0) - ((a[1].inputTokens ?? 0) + (a[1].outputTokens ?? 0)))[0];

  const cacheRead = usage.cache_read_input_tokens ?? main?.[1].cacheReadInputTokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? main?.[1].cacheCreationInputTokens ?? 0;
  const input = usage.input_tokens ?? main?.[1].inputTokens ?? 0;
  const output = usage.output_tokens ?? main?.[1].outputTokens ?? 0;
  const responseModel = main?.[0] ? canonicalizeModelKey(main[0]) : canonical;

  return {
    text: String(parsed.result ?? ""),
    requestedModel: canonical,
    responseModel,
    usage: {
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: cacheWrite,
      totalInputTokens: input + cacheRead + cacheWrite,
      costUsd: main?.[1].costUSD ?? parsed.total_cost_usd ?? 0,
    },
    billedCostUsd: parsed.total_cost_usd ?? 0,
    durationMs: parsed.duration_api_ms ?? parsed.duration_ms ?? wallMs,
    wallMs,
    responseId: parsed.session_id,
  };
}

function canonicalizeModelKey(key: string): string {
  // CLI keys look like "claude-haiku-4-5-20251001"; keep the date-free canonical name.
  return key.replace(/-\d{8}$/, "");
}
