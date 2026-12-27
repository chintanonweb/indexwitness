import type { QueryId } from "../db/workload.js";

/**
 * naive:    tool results are logged but never reach the model.
 * feedback: the naive loop and prompt, plus tool results in the next prompt.
 * trimmed:  feedback, but only the latest tool results stay in the prompt, to save tokens.
 * pinned:   trimmed, but the first query plan and the first benchmark always stay in the prompt too.
 * gated:    trimmed, but a final answer is rejected until every tool result has been in front of the model.
 * guarded:  feedback, plus a stricter prompt, evidence checklist, loop guard and lower token budget.
 */
export const AGENT_MODES = ["naive", "feedback", "trimmed", "pinned", "gated", "guarded"] as const;

export type AgentMode = (typeof AGENT_MODES)[number];

export function isAgentMode(value: unknown): value is AgentMode {
  return AGENT_MODES.some((mode) => mode === value);
}

export type RunStatus = "completed" | "failed" | "guardrail";

export interface StepBenchmark {
  medianMs: number;
  minMs: number;
  maxMs: number;
  runs: number;
  rowsReturned: number;
  sample?: unknown[];
}

export interface RunStep {
  index: number;
  kind: "model" | "tool" | "guard" | "final" | "error";
  name: string;
  thought?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  resultPreview?: string;
  fullResult?: unknown;
  error?: string;
  durationMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  spanId?: string;
  timestamp: string;
}

export interface FinalReport {
  diagnosis: string;
  indexSql: string;
  speedupNote?: string;
}

/** Final-answer claims compared in code with tool output and the real query plan. */
export interface ClaimCheck {
  /** Millisecond values quoted in the final answer. */
  timingsQuoted: number;
  /** Quoted values that match a benchmark_query result from the same run. */
  timingsMatched: number;
  /** Tables the answer says the slow query read in full. */
  claimedScans: string[];
  /** Claimed scans with no matching SCAN line in the real plan before the fix. */
  inventedScans: string[];
}

export interface BenchmarkSummary {
  runs: number;
  beforeMs: number | null;
  afterMs: number | null;
  speedup: number | null;
  rowsReturned: number | null;
  sample: unknown[] | null;
}

export interface AgentRunResult {
  id: string;
  mode: AgentMode;
  /** Which workload query was investigated. */
  queryId?: QueryId;
  engine: string;
  model: string;
  sentryEnabled: boolean;
  traceId: string | null;
  traceUrl: string | null;
  conversationId: string;
  incidentId: string;
  status: RunStatus;
  stopReason: string;
  error?: string;
  startedAt: string;
  finishedAt: string;
  wallMs: number;
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  guardrailTrips: number;
  tokensIn: number;
  tokensOut: number;
  totalTokens: number;
  costUsd: number;
  /** How many model calls had at least one tool result in their input. */
  modelCallsWithToolResults: number;
  /** Total tool-result messages included across all model inputs. */
  toolResultsInContext: number;
  /** Tool results in the input of the call that wrote the final answer, against tool calls that finished. */
  evidence?: {
    delivered: number;
    finished: number;
    /** Whether the first query plan, from before any fix, was still in that input. Not stored for older runs. */
    originalPlan?: boolean;
  };
  /** Final answers rejected because tool results were missing from the input. */
  gateBlocks?: number;
  /** True only when the final report is backed by a planner-verified index and real tool results were in context. */
  grounded: boolean;
  steps: RunStep[];
  finalReport: FinalReport | null;
  claimCheck?: ClaimCheck | null;
  benchmark: BenchmarkSummary;
  planBefore: string[];
  planAfter: string[];
  indexUsedAfter: boolean;
  database: {
    tables: number;
    ordersRows: number;
    sizeBeforeMb: number;
    sizeAfterMb: number;
  };
}

export interface HistoryEntry {
  role: "user" | "assistant" | "tool";
  content: string;
  name?: string;
  callId?: string;
  ok?: boolean;
  raw?: string;
}

export interface RunEvent {
  type: "run_started" | "step" | "run_finished";
  run: AgentRunResult;
  step?: RunStep;
}
