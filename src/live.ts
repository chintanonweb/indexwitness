import type { IncomingMessage, ServerResponse } from "node:http";
import type { AgentMode, AgentRunResult, RunEvent, RunStep } from "./agent/types.js";

const HEARTBEAT_MS = 15_000;

interface SseClient {
  id: number;
  res: ServerResponse;
  heartbeat: NodeJS.Timeout | null;
}

interface CurrentRun {
  /** Id reserved by the HTTP handler before the runner emits run_started. */
  pendingId: string;
  /** Replaced with the runner's real run id once run_started arrives. */
  runId: string | null;
  mode: AgentMode;
  /** JSON-cloned snapshot of the run in progress. Never shares references with the runner. */
  snapshot: AgentRunResult | null;
}

/** Payload sent for every SSE event. `run` is always a self-contained snapshot. */
export interface RunStreamPayload {
  run: AgentRunResult;
}

export interface StepStreamPayload {
  run: AgentRunResult;
  step: RunStep;
}

export interface FinishedStreamPayload {
  run: AgentRunResult | null;
  error?: string;
}

function clone<T>(value: T): T {
  // structuredClone keeps optional fields intact and never aliases the runner's live objects.
  return structuredClone(value);
}

/**
 * Single source of truth for "may a run start now?" plus the live snapshot and SSE fan-out.
 * The server is single-threaded and runs are guarded by one CurrentRun slot, so a run can
 * never overlap another: tryBegin() fails until the active run has finished or aborted.
 */
export class RunRegistry {
  private current: CurrentRun | null = null;
  private finished: AgentRunResult[] = [];
  private clients = new Set<SseClient>();
  private nextClientId = 1;

  isRunning(): boolean {
    return this.current !== null;
  }

  currentRunId(): string | null {
    if (!this.current) return null;
    return this.current.snapshot?.id ?? this.current.runId ?? this.current.pendingId;
  }

  /** Reserve the single run slot. Returns false when a run is already active. */
  tryBegin(pendingId: string, mode: AgentMode): boolean {
    if (this.current) return false;
    this.current = { pendingId, runId: null, mode, snapshot: null };
    return true;
  }

  /** Snapshot of the in-progress run, or null when idle. */
  activeSnapshot(): AgentRunResult | null {
    const snapshot = this.current?.snapshot;
    return snapshot ? clone(snapshot) : null;
  }

  /** Live snapshot lookup by pending or real run id (used by GET /api/runs/:id). */
  liveSnapshot(id: string): AgentRunResult | null {
    const cur = this.current;
    if (!cur) return null;
    if (cur.runId !== id && cur.pendingId !== id) return null;
    return cur.snapshot ? clone(cur.snapshot) : null;
  }

  /** Finished runs recorded in memory by this server process, newest first. */
  finishedRuns(): AgentRunResult[] {
    return this.finished.slice();
  }

  /** Apply a runner event: update the snapshot, broadcast it, and record finished runs. */
  handleEvent(pendingId: string, event: RunEvent): void {
    const cur = this.current;
    if (!cur || cur.pendingId !== pendingId) {
      // Finished events are still worth remembering even if the slot was already released.
      if (event.type === "run_finished" && event.run) this.rememberFinished(clone(event.run));
      return;
    }

    if (event.type === "run_started") {
      // The runner reuses one mutable object; clone immediately and never keep the original.
      const snapshot = clone(event.run);
      cur.runId = snapshot.id;
      cur.snapshot = snapshot;
      this.broadcast("run_started", { run: snapshot } satisfies RunStreamPayload);
      return;
    }

    if (event.type === "step") {
      if (!cur.snapshot || !event.step) return;
      const step = clone(event.step);
      const existing = cur.snapshot.steps.findIndex((s) => s.index === step.index);
      if (existing >= 0) cur.snapshot.steps[existing] = step;
      else cur.snapshot.steps.push(step);
      const payload: StepStreamPayload = { run: clone(cur.snapshot), step };
      this.broadcast("step", payload);
      return;
    }

    if (event.type === "run_finished") {
      this.finishCurrent(cur, event.run);
    }
  }

  /** Safety net: if the runner resolved without a run_finished event, finish the run here. */
  ensureFinished(pendingId: string, result: AgentRunResult): void {
    const cur = this.current;
    if (cur && cur.pendingId === pendingId) this.finishCurrent(cur, result);
  }

  /** Release the slot after an unexpected runner failure (no AgentRunResult available). */
  abort(pendingId: string, message: string): void {
    const cur = this.current;
    if (!cur || cur.pendingId !== pendingId) return;
    this.current = null;
    this.broadcast("run_finished", { run: null, error: message } satisfies FinishedStreamPayload);
  }

  clientCount(): number {
    return this.clients.size;
  }

  /** Attach an SSE client. Sends a heartbeat comment every 15s and cleans up on close. */
  addClient(req: IncomingMessage, res: ServerResponse): void {
    const client: SseClient = { id: this.nextClientId++, res, heartbeat: null };
    this.clients.add(client);

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    req.socket.setNoDelay(true);
    req.socket.setTimeout(0);

    this.writeRaw(client, ": connected\n\n");

    // Late joiners immediately receive the in-progress snapshot so they can follow it.
    const snapshot = this.current?.snapshot;
    if (snapshot) {
      this.writeRaw(client, this.formatEvent("run_started", { run: snapshot } satisfies RunStreamPayload));
    }

    client.heartbeat = setInterval(() => {
      this.writeRaw(client, ": heartbeat\n\n");
    }, HEARTBEAT_MS);
    client.heartbeat.unref();

    const cleanup = () => this.removeClient(client);
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  /** End every SSE connection (used on shutdown). */
  closeAllClients(): void {
    for (const client of [...this.clients]) {
      this.removeClient(client);
      try {
        client.res.end();
      } catch {
        // The socket is already gone.
      }
    }
  }

  private finishCurrent(cur: CurrentRun, result: AgentRunResult): void {
    const finalRun = clone(result);
    this.rememberFinished(finalRun);
    this.current = null;
    this.broadcast("run_finished", { run: finalRun } satisfies FinishedStreamPayload);
  }

  private rememberFinished(result: AgentRunResult): void {
    this.finished = [result, ...this.finished.filter((r) => r.id !== result.id)].slice(0, 100);
  }

  private formatEvent(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }

  private broadcast(event: string, data: unknown): void {
    if (this.clients.size === 0) return;
    const chunk = this.formatEvent(event, data);
    for (const client of [...this.clients]) this.writeRaw(client, chunk);
  }

  private writeRaw(client: SseClient, chunk: string): void {
    const { res } = client;
    if (res.writableEnded || res.destroyed) {
      this.removeClient(client);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      this.removeClient(client);
    }
  }

  private removeClient(client: SseClient): void {
    if (!this.clients.delete(client)) return;
    if (client.heartbeat) {
      clearInterval(client.heartbeat);
      client.heartbeat = null;
    }
  }
}
