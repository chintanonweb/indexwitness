import "dotenv/config";
import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestedModel } from "./agent/claude.js";
import { runAgent } from "./agent/runner.js";
import { isAgentMode, type AgentRunResult } from "./agent/types.js";
import { RunRegistry } from "./live.js";
import { sentryEnabled } from "./telemetry/sentry.js";

const HOST = "127.0.0.1";
const DEFAULT_PORT = 4310;
const HEARTBEAT_NOTE = "SSE heartbeats every 15s";
const MAX_BODY_BYTES = 16 * 1024;
const MAX_PERSISTED_RUNS = 100;

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(APP_ROOT, "public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

const STATIC_SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function parsePort(raw: string | undefined): number {
  if (!raw) return DEFAULT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT;
}

const PORT = parsePort(process.env.PORT);
const registry = new RunRegistry();

// ---------------------------------------------------------------------------
// Persisted run history (data/runs.json). Re-read lazily whenever the file
// changes; INDEXWITNESS_RUNS_FILE is an optional override for tests/fixtures.
// ---------------------------------------------------------------------------

function runsFilePath(): string {
  const override = process.env.INDEXWITNESS_RUNS_FILE;
  return path.resolve(override && override.trim().length > 0 ? override : path.join(process.cwd(), "data", "runs.json"));
}

function isRunLike(value: unknown): value is AgentRunResult {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.id === "string" && isAgentMode(rec.mode);
}

interface RunsFileCache {
  file: string;
  mtimeMs: number;
  size: number;
  runs: AgentRunResult[];
}

let runsCache: RunsFileCache | null = null;

function loadPersistedRuns(): AgentRunResult[] {
  const file = runsFilePath();
  let stats: { mtimeMs: number; size: number };
  try {
    const st = statSync(file);
    stats = { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    // Missing file is a normal empty state, not an error.
    if (runsCache?.file === file) runsCache = null;
    return [];
  }

  if (runsCache && runsCache.file === file && runsCache.mtimeMs === stats.mtimeMs && runsCache.size === stats.size) {
    return runsCache.runs;
  }

  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const list = parsed && typeof parsed === "object" ? (parsed as { runs?: unknown }).runs : undefined;
    const runs = Array.isArray(list) ? list.filter(isRunLike) : [];
    runsCache = { file, mtimeMs: stats.mtimeMs, size: stats.size, runs };
    return runs;
  } catch {
    // A half-written or corrupt file should not take the dashboard down: keep the last good read.
    return runsCache?.file === file ? runsCache.runs : [];
  }
}

function timeValue(iso: string | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Persisted runs merged with in-memory finished runs, deduped by id, newest first. */
function mergedRuns(): AgentRunResult[] {
  const byId = new Map<string, AgentRunResult>();
  for (const run of loadPersistedRuns()) byId.set(run.id, run);
  for (const run of registry.finishedRuns()) byId.set(run.id, run);
  return [...byId.values()]
    .sort((a, b) => {
      const started = timeValue(b.startedAt) - timeValue(a.startedAt);
      if (started !== 0) return started;
      const finished = timeValue(b.finishedAt) - timeValue(a.finishedAt);
      if (finished !== 0) return finished;
      return b.id.localeCompare(a.id);
    })
    .slice(0, MAX_PERSISTED_RUNS);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function writeText(res: ServerResponse, status: number, text: string, extra: Record<string, string> = {}): void {
  const body = Buffer.from(text, "utf8");
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });
  res.end(body);
}

function methodNotAllowed(res: ServerResponse, allowed: string): void {
  writeJson(res, 405, { error: `Method not allowed. Use ${allowed}.` });
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > limit) {
        finish(() => reject(new HttpError(413, "Request body is too large.")));
        req.resume();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => finish(() => resolve(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", () => finish(() => reject(new HttpError(400, "Could not read request body."))));
    req.on("aborted", () => finish(() => reject(new HttpError(400, "Request was aborted."))));
  });
}

// ---------------------------------------------------------------------------
// API handlers
// ---------------------------------------------------------------------------

function handleStatus(res: ServerResponse): void {
  const model = getRequestedModel();
  writeJson(res, 200, {
    ok: true,
    running: registry.isRunning(),
    currentRunId: registry.currentRunId(),
    sentryEnabled: sentryEnabled(),
    model: model.canonical,
    engine: `Claude CLI (${model.canonical})`,
  });
}

function handleRunById(res: ServerResponse, rawId: string): void {
  let id: string;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    writeJson(res, 400, { error: "Invalid run id." });
    return;
  }
  if (!id || id.includes("/")) {
    writeJson(res, 404, { error: "Run not found." });
    return;
  }

  const live = registry.liveSnapshot(id);
  if (live) {
    res.setHeader("X-IndexWitness-Run-State", "live");
    writeJson(res, 200, live);
    return;
  }

  const finished = mergedRuns().find((run) => run.id === id);
  if (finished) {
    res.setHeader("X-IndexWitness-Run-State", "finished");
    writeJson(res, 200, finished);
    return;
  }

  writeJson(res, 404, { error: `Run "${id}" was not found.` });
}

/** Runs cost money, so only this dashboard may start one: no other origin, no rebound host name. */
function assertLocalRequest(req: IncomingMessage): void {
  const host = req.headers.host ?? "";
  const origin = req.headers.origin;
  const isLocal = host === `${HOST}:${PORT}` || host === `localhost:${PORT}`;
  if (!isLocal || (origin !== undefined && origin !== `http://${host}`)) {
    throw new HttpError(403, "Cross-origin requests are not allowed.");
  }
}

async function handleStartRun(req: IncomingMessage, res: ServerResponse): Promise<void> {
  assertLocalRequest(req);
  const raw = await readBody(req, MAX_BODY_BYTES);

  let parsed: unknown = null;
  if (raw.trim().length > 0) {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new HttpError(400, 'Request body must be valid JSON: { "mode": "naive" | "feedback" | "trimmed" | "pinned" | "gated" | "guarded" }.');
    }
  }
  const mode = parsed && typeof parsed === "object" ? (parsed as { mode?: unknown }).mode : undefined;
  if (!isAgentMode(mode)) {
    throw new HttpError(400, 'mode must be "naive", "feedback", "trimmed", "pinned", "gated" or "guarded".');
  }

  if (registry.isRunning()) {
    throw new HttpError(409, "A run is already in progress. Runs are sequential; wait for it to finish.");
  }

  // Reserve the slot before doing any work so two requests can never start together.
  const pendingId = `run_pending_${randomBytes(4).toString("hex")}`;
  if (!registry.tryBegin(pendingId, mode)) {
    throw new HttpError(409, "A run is already in progress. Runs are sequential; wait for it to finish.");
  }

  // runAgent emits run_started synchronously before its first await, so the runner's own
  // run id is normally known by the time runAgent() returns its promise.
  const captured: { id: string | null } = { id: null };
  try {
    const pending = runAgent({
      mode,
      onEvent: (event) => {
        if (event.type === "run_started") captured.id = event.run.id;
        try {
          registry.handleEvent(pendingId, event);
        } catch (err) {
          console.error("[indexwitness] failed to record run event:", err);
        }
      },
    });
    pending.then(
      (result) => {
        // Normally a no-op: run_finished already closed the slot and saved the run.
        try {
          registry.ensureFinished(pendingId, result);
        } catch (err) {
          console.error("[indexwitness] failed to finalize run:", err);
        }
      },
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error("[indexwitness] run failed before producing a result:", message);
        registry.abort(pendingId, message);
      }
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    registry.abort(pendingId, message);
    throw new HttpError(500, `Could not start run: ${message}`);
  }

  writeJson(res, 202, { runId: captured.id ?? pendingId, mode });
}

async function handleApi(req: IncomingMessage, res: ServerResponse, method: string, pathname: string): Promise<void> {
  if (pathname === "/api/health") {
    if (method !== "GET") return methodNotAllowed(res, "GET");
    writeJson(res, 200, { ok: true });
    return;
  }

  if (pathname === "/api/status") {
    if (method !== "GET") return methodNotAllowed(res, "GET");
    handleStatus(res);
    return;
  }

  if (pathname === "/api/runs") {
    if (method === "GET") {
      writeJson(res, 200, { runs: mergedRuns() });
      return;
    }
    if (method === "POST") {
      await handleStartRun(req, res);
      return;
    }
    return methodNotAllowed(res, "GET, POST");
  }

  if (pathname === "/api/active") {
    if (method !== "GET") return methodNotAllowed(res, "GET");
    const active = registry.activeSnapshot();
    writeJson(res, 200, { active });
    return;
  }

  if (pathname.startsWith("/api/runs/")) {
    if (method !== "GET") return methodNotAllowed(res, "GET");
    handleRunById(res, pathname.slice("/api/runs/".length));
    return;
  }

  writeJson(res, 404, { error: "Not found." });
}

// ---------------------------------------------------------------------------
// Static files (public/)
// ---------------------------------------------------------------------------

function serveStatic(rawPathname: string, headOnly: boolean, res: ServerResponse): void {
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    writeText(res, 400, "Bad request.");
    return;
  }
  if (pathname.includes("\0")) {
    writeText(res, 400, "Bad request.");
    return;
  }

  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const filePath = path.resolve(PUBLIC_DIR, relative);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    writeText(res, 404, "Not found.");
    return;
  }

  let stats: { isFile(): boolean; size: number };
  try {
    stats = statSync(filePath);
  } catch {
    writeText(res, 404, "Not found.");
    return;
  }
  if (!stats.isFile()) {
    writeText(res, 404, "Not found.");
    return;
  }

  const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
  let body: Buffer;
  try {
    body = readFileSync(filePath);
  } catch {
    writeText(res, 500, "Could not read file.");
    return;
  }

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": body.length,
    "Cache-Control": "no-cache",
    ...STATIC_SECURITY_HEADERS,
  });
  res.end(headOnly ? undefined : body);
}

// ---------------------------------------------------------------------------
// Request routing
// ---------------------------------------------------------------------------

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  if (pathname === "/api/stream") {
    if (method !== "GET") return methodNotAllowed(res, "GET");
    registry.addClient(req, res);
    return;
  }

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    await handleApi(req, res, method, pathname);
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    writeText(res, 405, "Method not allowed.", { Allow: "GET, HEAD" });
    return;
  }
  serveStatic(pathname, method === "HEAD", res);
}

const server = createServer((req, res) => {
  handleRequest(req, res).catch((err: unknown) => {
    if (res.headersSent) {
      try {
        res.end();
      } catch {
        // Nothing left to do for this socket.
      }
      return;
    }
    if (err instanceof HttpError) {
      writeJson(res, err.status, { error: err.message });
      return;
    }
    console.error("[indexwitness] request failed:", err);
    writeJson(res, 500, { error: "Internal server error." });
  });
});

// Long-lived SSE responses must not be cut off by request timeouts.
server.requestTimeout = 0;
server.headersTimeout = 60_000;

server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[indexwitness] port ${PORT} is already in use. Set PORT to a free port and retry.`);
  } else {
    console.error("[indexwitness] server error:", err);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const model = getRequestedModel();
  const sentry = sentryEnabled() ? "connected" : "not configured";
  console.log("IndexWitness live dashboard");
  console.log(`  URL        http://${HOST}:${PORT}`);
  console.log(`  Model      ${model.canonical} (Claude CLI)`);
  console.log(`  Sentry     ${sentry} (Agent Tracing)`);
  console.log(`  Runs file  ${runsFilePath()}`);
  console.log(`  Stream     GET /api/stream (${HEARTBEAT_NOTE})`);
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[indexwitness] ${signal} received, shutting down.`);
  if (registry.isRunning()) console.log("[indexwitness] note: a run was still in progress; it will not be saved.");
  registry.closeAllClients();
  server.close(() => process.exit(0));
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, 750).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
