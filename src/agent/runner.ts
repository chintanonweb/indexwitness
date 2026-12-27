import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { Sentry, initSentry, newCallId, sentryEnabled, traceUrl } from "../telemetry/sentry.js";
import { SEED_DB, dbSizeMb, resetWorkDb, seedDatabase } from "../db/seed.js";
import { WORKLOAD, type QueryId, type WorkloadQuery } from "../db/workload.js";
import { benchmarkQuery, listIndexes, openWorkDb, queryPlan } from "../db/queries.js";
import { callClaude, ClaudeCliError, getRequestedModel } from "./claude.js";
import { GUARDED_SYSTEM_PROMPT, NAIVE_SYSTEM_PROMPT, buildTaskPrompt, buildUserPrompt } from "./prompts.js";
import { checkClaims } from "./claims.js";
import { saveRun } from "./history.js";
import { parseAgentAction, stableArgsKey, type AgentAction } from "./parse.js";
import { TOOL_DEFINITIONS, ToolError, executeTool } from "./tools.js";
import type {
  AgentMode,
  AgentRunResult,
  BenchmarkSummary,
  FinalReport,
  HistoryEntry,
  RunEvent,
  RunStatus,
  RunStep,
  StepBenchmark,
} from "./types.js";

const MAX_STEPS: Record<AgentMode, number> = { naive: 10, feedback: 10, trimmed: 10, pinned: 10, gated: 12, guarded: 11 };
const MAX_TOKENS: Record<AgentMode, number> = { naive: 80_000, feedback: 80_000, trimmed: 80_000, pinned: 80_000, gated: 80_000, guarded: 45_000 };

const VERSION_LABELS: Record<AgentMode, string> = { naive: "v1 naive", feedback: "v1 + feedback", trimmed: "trimmed", pinned: "trimmed + pinned", gated: "trimmed + gate", guarded: "v2 guarded" };
const AGENT_NAMES: Record<AgentMode, string> = {
  naive: "IndexWitness v1 (naive)",
  feedback: "IndexWitness v1 + feedback",
  trimmed: "IndexWitness trimmed",
  pinned: "IndexWitness trimmed + pinned",
  gated: "IndexWitness trimmed + gate",
  guarded: "IndexWitness v2 (guarded)",
};

/** How many tool results the trimmed modes keep in the prompt. */
const KEEP_TOOL_RESULTS = 3;
/** Tools whose first result, taken before any fix, is never dropped in pinned mode. */
const PINNED_TOOLS = ["get_query_plan", "benchmark_query"];

/** Drop all but the latest tool results. The model's own messages stay, as in most context trimming. */
export function trimToolResults(history: HistoryEntry[], keep: number, pinnedTools: string[] = []): HistoryEntry[] {
  const pinned = new Set(pinnedTools.map((name) => history.find((e) => e.role === "tool" && e.name === name)));
  let toDrop = Math.max(0, history.filter((e) => e.role === "tool").length - keep);
  return history.filter((e) => e.role !== "tool" || toDrop-- <= 0 || pinned.has(e));
}

type AttrMap = Record<string, string | number | boolean>;

interface RunOptions {
  mode: AgentMode;
  queryId?: QueryId;
  onEvent?: (event: RunEvent) => void;
}

function ensureSeed(): void {
  if (!existsSync(SEED_DB)) seedDatabase(SEED_DB);
}

function shortId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
}

function preview(value: unknown, max = 420): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function toolDescriptionsJson(): string {
  return JSON.stringify(TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description, parameters: t.params })));
}

/** Convert our internal transcript into the OpenTelemetry GenAI message shape Sentry renders. */
function toSentryMessages(entries: HistoryEntry[]): unknown[] {
  const out: unknown[] = [];
  for (const entry of entries) {
    if (entry.role === "user") {
      out.push({ role: "user", parts: [{ type: "text", content: entry.content }] });
    } else if (entry.role === "assistant") {
      const parts: unknown[] = [];
      const action = parseAgentAction(entry.content);
      if (action?.type === "tool_call") {
        parts.push({ type: "text", content: action.thought || "Calling a tool." });
        parts.push({ type: "tool_call", id: entry.callId ?? "call_unknown", name: action.tool, arguments: action.args });
      } else if (action?.type === "final") {
        parts.push({ type: "text", content: action.diagnosis || action.thought || entry.content });
      } else {
        parts.push({ type: "text", content: entry.content });
      }
      out.push({ role: "assistant", parts });
    } else {
      out.push({
        role: "tool",
        parts: [
          {
            type: "tool_call_response",
            id: entry.callId ?? "call_unknown",
            name: entry.name ?? "tool",
            response: entry.content,
          },
        ],
      });
    }
  }
  return out;
}

function chatOutputMessages(action: AgentAction | null, rawText: string, callId: string): unknown[] {
  if (action?.type === "tool_call") {
    return [
      {
        role: "assistant",
        parts: [
          { type: "text", content: action.thought || "Calling a tool." },
          { type: "tool_call", id: callId, name: action.tool, arguments: action.args },
        ],
      },
    ];
  }
  if (action?.type === "final") {
    return [{ role: "assistant", parts: [{ type: "text", content: [action.diagnosis, action.speedup_note].filter(Boolean).join("\n\n") || action.thought || rawText }] }];
  }
  return [{ role: "assistant", parts: [{ type: "text", content: rawText }] }];
}

function extractBenchmark(result: unknown): StepBenchmark | null {
  if (!result || typeof result !== "object") return null;
  const rec = result as Record<string, unknown>;
  if (typeof rec.medianMs !== "number") return null;
  return {
    medianMs: rec.medianMs,
    minMs: typeof rec.minMs === "number" ? rec.minMs : rec.medianMs,
    maxMs: typeof rec.maxMs === "number" ? rec.maxMs : rec.medianMs,
    runs: typeof rec.runs === "number" ? rec.runs : 1,
    rowsReturned: typeof rec.rowsReturned === "number" ? rec.rowsReturned : 0,
    sample: Array.isArray(rec.sample) ? rec.sample : [],
  };
}

function extractPlan(result: unknown): string[] | null {
  if (!result || typeof result !== "object") return null;
  const plan = (result as { plan?: unknown }).plan;
  return Array.isArray(plan) ? plan.map(String) : null;
}

interface RunState {
  query: WorkloadQuery;
  mode: AgentMode;
  runId: string;
  conversationId: string;
  incidentId: string;
  startedAt: string;
  startedPerf: number;
  steps: RunStep[];
  history: HistoryEntry[];
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  guardrailTrips: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  modelCallsWithToolResults: number;
  toolResultsInContext: number;
  evidence: { delivered: number; finished: number; originalPlan: boolean };
  gateBlocks: number;
  indexCreated: { name: string; sql: string } | null;
  agentBenchBefore: StepBenchmark | null;
  agentBenchAfter: StepBenchmark | null;
  agentPlanAfter: string[] | null;
  finalReport: FinalReport | null;
  lastCallKey: string | null;
  repeatCount: number;
  consecutiveParseFailures: number;
  nudges: number;
  stopReason: string;
  error?: string;
  status: RunStatus;
}

function buildResult(
  state: RunState,
  db: DatabaseSync,
  base: {
    traceId: string | null;
    dbSizeBefore: number;
    groundBeforeMs: number;
    groundRows: number;
    groundSample: unknown[];
    groundPlanBefore: string[];
    model: string;
    engine: string;
  }
): AgentRunResult {
  const planAfter = queryPlan(db, state.query.sql).map((r) => r.detail);
  const indexUsedAfter = Boolean(state.indexCreated && planAfter.some((d) => d.includes(state.indexCreated!.name)));
  let afterMs: number | null = null;
  if (state.indexCreated) {
    afterMs = benchmarkQuery(db, state.query.sql, 5).medianMs;
  }
  const grounded =
    state.status === "completed" &&
    state.modelCallsWithToolResults > 0 &&
    state.evidence.delivered >= state.evidence.finished &&
    state.indexCreated !== null &&
    indexUsedAfter &&
    afterMs !== null;
  const benchmark: BenchmarkSummary = {
    runs: 5,
    beforeMs: base.groundBeforeMs,
    afterMs,
    speedup: afterMs && afterMs > 0 ? Math.round((base.groundBeforeMs / afterMs) * 100) / 100 : null,
    rowsReturned: base.groundRows,
    sample: base.groundSample,
  };
  const totalTokens = state.tokensIn + state.tokensOut;
  return {
    id: state.runId,
    mode: state.mode,
    queryId: state.query.id,
    engine: base.engine,
    model: base.model,
    sentryEnabled: sentryEnabled(),
    traceId: base.traceId,
    traceUrl: base.traceId ? traceUrl(base.traceId, Date.parse(state.startedAt) / 1000) : null,
    conversationId: state.conversationId,
    incidentId: state.incidentId,
    status: state.status,
    stopReason: state.stopReason,
    error: state.error,
    startedAt: state.startedAt,
    finishedAt: new Date().toISOString(),
    wallMs: Math.round(performance.now() - state.startedPerf),
    modelCalls: state.modelCalls,
    toolCalls: state.toolCalls,
    toolErrors: state.toolErrors,
    guardrailTrips: state.guardrailTrips,
    tokensIn: state.tokensIn,
    tokensOut: state.tokensOut,
    totalTokens,
    costUsd: Math.round(state.costUsd * 1_000_000) / 1_000_000,
    modelCallsWithToolResults: state.modelCallsWithToolResults,
    toolResultsInContext: state.toolResultsInContext,
    evidence: state.evidence,
    gateBlocks: state.gateBlocks,
    grounded,
    steps: state.steps,
    finalReport: state.finalReport,
    claimCheck: checkClaims(state.finalReport, state.steps, base.groundPlanBefore, state.query.aliases),
    benchmark,
    planBefore: base.groundPlanBefore,
    planAfter,
    indexUsedAfter,
    database: {
      tables: 6,
      ordersRows: 420_000,
      sizeBeforeMb: base.dbSizeBefore,
      sizeAfterMb: dbSizeMb(),
    },
  };
}

export async function runAgent(options: RunOptions): Promise<AgentRunResult> {
  const { mode, onEvent } = options;
  const query = WORKLOAD[options.queryId ?? "revenue"];
  const taskPrompt = buildTaskPrompt(query.sql);
  initSentry();
  ensureSeed();
  resetWorkDb();

  const model = getRequestedModel();
  const db = openWorkDb();
  const dbSizeBefore = dbSizeMb();
  const groundBefore = benchmarkQuery(db, query.sql, 5);
  const groundRows = groundBefore.rowsReturned;
  const groundSample = groundBefore.sample;
  const groundBeforeMs = groundBefore.medianMs;
  const groundPlanBefore = queryPlan(db, query.sql).map((r) => r.detail);

  const state: RunState = {
    query,
    mode,
    runId: shortId("run"),
    conversationId: shortId(`conv_iw_${mode}`),
    incidentId: `INC-${new Date().toISOString().slice(0, 10)}-${randomBytes(2).toString("hex").toUpperCase()}`,
    startedAt: new Date().toISOString(),
    startedPerf: performance.now(),
    steps: [],
    history: [{ role: "user", content: taskPrompt }],
    modelCalls: 0,
    toolCalls: 0,
    toolErrors: 0,
    guardrailTrips: 0,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    modelCallsWithToolResults: 0,
    toolResultsInContext: 0,
    evidence: { delivered: 0, finished: 0, originalPlan: false },
    gateBlocks: 0,
    indexCreated: null,
    agentBenchBefore: null,
    agentBenchAfter: null,
    agentPlanAfter: null,
    finalReport: null,
    lastCallKey: null,
    repeatCount: 0,
    consecutiveParseFailures: 0,
    nudges: 0,
    stopReason: "Agent did not finish.",
    status: "failed",
  };

  const agentName = AGENT_NAMES[mode];
  const systemPrompt = mode === "guarded" ? GUARDED_SYSTEM_PROMPT : NAIVE_SYSTEM_PROMPT;
  const feedResults = mode !== "naive";
  let resultRef: AgentRunResult | null = null;
  const emitStep = (step: RunStep) => {
    state.steps.push(step);
    if (onEvent && resultRef) onEvent({ type: "step", run: resultRef, step });
  };

  const runBody = async (): Promise<AgentRunResult> => {
    const run = await Sentry.withIsolationScope(async () => {
      Sentry.setConversationId(state.conversationId);
      Sentry.setUser({ id: `indexwitness-${mode}`, username: `${mode}-console` });

      return await Sentry.startNewTrace(async () => {
        return await Sentry.startSpan(
          {
            name: `invoke_agent IndexWitness (${VERSION_LABELS[mode]})`,
            op: "gen_ai.invoke_agent",
            attributes: {
              "gen_ai.operation.name": "invoke_agent",
              "gen_ai.agent.name": agentName,
              "gen_ai.pipeline.name": "indexwitness-db-tuning",
              "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: taskPrompt }] }]),
              "app.mode": mode,
              "app.query.id": query.id,
              "app.incident_id": state.incidentId,
              "app.conversation_id": state.conversationId,
              "app.db.size_mb_before": dbSizeBefore,
              "app.db.orders_rows": 420_000,
              "app.query.before_ms": groundBeforeMs,
            },
          },
          async (rootSpan) => {
            const traceId = rootSpan.spanContext().traceId;
            const ctx = { traceId };

            const callModel = async (stepIndex: number, userPrompt: string, inputEntries: HistoryEntry[]) => {
              const requestAttributes: AttrMap = {
                "gen_ai.operation.name": "chat",
                "gen_ai.request.model": model.canonical,
                "gen_ai.provider.name": "anthropic",
                "gen_ai.agent.name": agentName,
                "gen_ai.system_instructions": systemPrompt,
                "gen_ai.input.messages": JSON.stringify(toSentryMessages(inputEntries)),
                "gen_ai.tool.definitions": toolDescriptionsJson(),
              };
              return await Sentry.startSpan(
                { name: `chat ${model.canonical}`, op: "gen_ai.chat", attributes: requestAttributes },
                async (span) => {
                  const t0 = performance.now();
                  try {
                    const res = await callClaude(systemPrompt, userPrompt);
                    const action = parseAgentAction(res.text);
                    const callId = newCallId();
                    const attrs: AttrMap = {
                      "gen_ai.response.model": res.responseModel,
                      "gen_ai.response.id": res.responseId ?? callId,
                      "gen_ai.output.messages": JSON.stringify(chatOutputMessages(action, res.text, callId)),
                      "gen_ai.usage.input_tokens": res.usage.totalInputTokens,
                      "gen_ai.usage.output_tokens": res.usage.outputTokens,
                    };
                    if (res.usage.cacheReadInputTokens > 0) attrs["gen_ai.usage.cache_read.input_tokens"] = res.usage.cacheReadInputTokens;
                    if (res.usage.cacheCreationInputTokens > 0) attrs["gen_ai.usage.cache_creation.input_tokens"] = res.usage.cacheCreationInputTokens;
                    if (res.usage.inputTokens > 0) attrs["app.tokens.uncached_input"] = res.usage.inputTokens;
                    span.setAttributes(attrs);
                    const durationMs = Math.round((performance.now() - t0) * 10) / 10;
                    return { ...res, action, callId, durationMs, spanId: span.spanContext().spanId };
                  } catch (err) {
                    span.setStatus({ code: 2, message: err instanceof Error ? err.message : "model_error" });
                    span.setAttribute("error.type", err instanceof ClaudeCliError ? "ClaudeCliError" : "Error");
                    throw err;
                  }
                }
              );
            };

            const callTool = async (stepIndex: number, toolName: string, args: Record<string, unknown>) => {
              const desc = TOOL_DEFINITIONS.find((t) => t.name === toolName)?.description ?? "";
              return await Sentry.startSpan(
                {
                  name: `execute_tool ${toolName}`,
                  op: "gen_ai.execute_tool",
                  attributes: {
                    "gen_ai.operation.name": "execute_tool",
                    "gen_ai.agent.name": agentName,
                    "gen_ai.tool.name": toolName,
                    "gen_ai.tool.description": desc,
                    "gen_ai.tool.call.arguments": JSON.stringify(args),
                  },
                },
                async (span) => {
                  const t0 = performance.now();
                  // Two plans from one run look alike in a trace, so say which schema each result came from.
                  if (toolName === "get_query_plan" || toolName === "benchmark_query") {
                    span.setAttribute("app.schema.stage", state.indexCreated ? "after_index" : "original");
                    span.setAttribute("app.schema.indexes", listIndexes(db).join(","));
                  }
                  try {
                    const outcome = await executeTool(db, toolName, args);
                    span.setAttribute("gen_ai.tool.call.result", JSON.stringify(outcome.result));
                    return { ...outcome, ok: true as const, spanId: span.spanContext().spanId };
                  } catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    span.setStatus({ code: 2, message });
                    span.setAttribute("error.type", err instanceof ToolError ? "ToolError" : "Error");
                    span.setAttribute("gen_ai.tool.call.result", JSON.stringify({ error: message }));
                    return {
                      name: toolName,
                      args,
                      result: null,
                      durationMs: Math.round((performance.now() - t0) * 100) / 100,
                      ok: false as const,
                      error: message,
                      spanId: span.spanContext().spanId,
                    };
                  }
                }
              );
            };

            const trims = mode === "trimmed" || mode === "pinned" || mode === "gated";
            // Set by the gate: the next call gets every result, trimmed or not.
            let sendEverything = false;
            const maxSteps = MAX_STEPS[mode];
            const maxTokens = MAX_TOKENS[mode];

            for (let stepIndex = 1; stepIndex <= maxSteps; stepIndex++) {
              if (state.tokensIn + state.tokensOut > maxTokens) {
                state.status = "guardrail";
                state.stopReason = `Token budget exceeded (${state.tokensIn + state.tokensOut} > ${maxTokens}).`;
                break;
              }

              // ---------- 1. Model call ----------
              const inputEntries =
                trims && !sendEverything ? trimToolResults(state.history, KEEP_TOOL_RESULTS, mode === "pinned" ? PINNED_TOOLS : []) : state.history.slice();
              sendEverything = false;
              const toolResultCount = inputEntries.filter((e) => e.role === "tool").length;
              if (toolResultCount > 0) state.modelCallsWithToolResults += 1;
              state.toolResultsInContext += toolResultCount;
              const originalPlan = state.history.find((e) => e.role === "tool" && e.name === "get_query_plan");
              state.evidence = {
                delivered: toolResultCount,
                finished: state.toolCalls,
                originalPlan: originalPlan !== undefined && inputEntries.includes(originalPlan),
              };
              const userPrompt = buildUserPrompt(inputEntries, feedResults);
              let modelOutcome: Awaited<ReturnType<typeof callModel>>;
              try {
                modelOutcome = await callModel(stepIndex, userPrompt, inputEntries);
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                state.error = message;
                state.status = "failed";
                state.stopReason = `Model call failed: ${message}`;
                emitStep({
                  index: state.steps.length + 1,
                  kind: "error",
                  name: "model_error",
                  ok: false,
                  error: message,
                  timestamp: new Date().toISOString(),
                });
                break;
              }

              state.modelCalls += 1;
              state.tokensIn += modelOutcome.usage.totalInputTokens;
              state.tokensOut += modelOutcome.usage.outputTokens;
              state.costUsd += modelOutcome.billedCostUsd;

              const action = modelOutcome.action;
              const modelStep: RunStep = {
                index: state.steps.length + 1,
                kind: "model",
                name: `chat ${modelOutcome.responseModel}`,
                thought: action?.thought,
                durationMs: modelOutcome.durationMs,
                tokensIn: modelOutcome.usage.totalInputTokens,
                tokensOut: modelOutcome.usage.outputTokens,
                costUsd: Math.round(modelOutcome.billedCostUsd * 1_000_000) / 1_000_000,
                ok: true,
                spanId: modelOutcome.spanId,
                timestamp: new Date().toISOString(),
              };
              if (action?.type === "tool_call") {
                modelStep.resultPreview = `${action.tool}(${preview(action.args, 140)})`;
              } else if (action?.type === "final") {
                modelStep.resultPreview = preview(action.diagnosis ?? "", 200);
              } else {
                modelStep.resultPreview = preview(modelOutcome.text, 180);
              }
              emitStep(modelStep);

              // Record the assistant turn exactly as the model produced it.
              state.history.push({
                role: "assistant",
                content: modelOutcome.text,
                callId: modelOutcome.callId,
              });

              if (!action) {
                state.consecutiveParseFailures += 1;
                emitStep({
                  index: state.steps.length + 1,
                  kind: "error",
                  name: "unparseable_reply",
                  ok: false,
                  error: "Model reply was not a valid agent action JSON object.",
                  resultPreview: preview(modelOutcome.text, 200),
                  timestamp: new Date().toISOString(),
                });
                if (state.consecutiveParseFailures >= 2) {
                  state.status = "failed";
                  state.stopReason = "Model returned unparseable replies twice.";
                  break;
                }
                state.history.push({
                  role: "user",
                  content:
                    'Your previous reply was not a single valid JSON object. Reply with exactly one JSON object: either {"type":"tool_call","tool":"...","args":{...},"thought":"..."} or {"type":"final","thought":"...","diagnosis":"...","index_sql":"...","speedup_note":"..."}.',
                });
                continue;
              }
              state.consecutiveParseFailures = 0;

              // ---------- 2. Final answer ----------
              if (action.type === "final") {
                const { delivered, finished } = state.evidence;
                if (mode === "gated" && delivered < finished) {
                  state.gateBlocks += 1;
                  sendEverything = true;
                  emitStep({
                    index: state.steps.length + 1,
                    kind: "guard",
                    name: "evidence_gate",
                    ok: false,
                    resultPreview: `Answer rejected: ${finished} tool calls finished, but only ${delivered} results were in the model's input.`,
                    // Kept for audit: the model never sees the rejected answer again.
                    fullResult: { diagnosis: action.diagnosis, indexSql: action.index_sql, speedupNote: action.speedup_note },
                    timestamp: new Date().toISOString(),
                  });
                  // Drop the rejected answer so the model writes a new one from the full results.
                  state.history.pop();
                  if (stepIndex === maxSteps) {
                    // No call left to rewrite it: no answer is better than an unsupported one.
                    state.stopReason = `Step limit reached (${maxSteps} model calls) with an answer that was missing evidence.`;
                  }
                  continue;
                }
                const missing: string[] = [];
                if (mode === "guarded") {
                  if (!state.indexCreated) missing.push("create an index on the working copy with create_index");
                  if (!state.agentBenchBefore) missing.push("benchmark the exact query before creating the index");
                  if (!state.agentBenchAfter) missing.push("benchmark the exact query after creating the index");
                  const planUsesIndex = Boolean(state.indexCreated && (state.agentPlanAfter ?? []).some((d) => d.includes(state.indexCreated!.name)));
                  if (!planUsesIndex) missing.push("run get_query_plan after creating the index and confirm it is used");
                }
                if (missing.length > 0 && state.nudges < 2 && stepIndex < maxSteps) {
                  state.nudges += 1;
                  emitStep({
                    index: state.steps.length + 1,
                    kind: "guard",
                    name: "evidence_check",
                    ok: false,
                    resultPreview: `Finish blocked. Missing: ${missing.join("; ")}`,
                    timestamp: new Date().toISOString(),
                  });
                  state.history.push({
                    role: "user",
                    content: `You tried to finish before the evidence was complete. Missing: ${missing.join("; ")}. Continue with the necessary tool calls; finish only after the verification checklist is satisfied.`,
                  });
                  continue;
                }
                state.finalReport = {
                  diagnosis: action.diagnosis ?? "",
                  indexSql: action.index_sql ?? state.indexCreated?.sql ?? "",
                  speedupNote: action.speedup_note,
                };
                if (state.status !== "guardrail") {
                  state.status = "completed";
                  state.stopReason =
                    state.evidence.delivered >= state.evidence.finished
                      ? "Agent completed the investigation and returned a verified fix."
                      : `Agent returned a final answer with ${state.evidence.delivered} of ${state.evidence.finished} tool results in its input.`;
                }
                emitStep({
                  index: state.steps.length + 1,
                  kind: "final",
                  name: "final_report",
                  thought: action.thought,
                  ok: true,
                  resultPreview: preview(action.diagnosis ?? "", 300),
                  timestamp: new Date().toISOString(),
                });
                break;
              }

              // ---------- 3. Tool call ----------
              const callKey = `${action.tool}:${stableArgsKey(action.args)}`;
              if (mode === "guarded") {
                if (callKey === state.lastCallKey) {
                  state.repeatCount += 1;
                } else {
                  state.lastCallKey = callKey;
                  state.repeatCount = 0;
                }
                if (state.repeatCount >= 1) {
                  state.guardrailTrips += 1;
                  if (state.repeatCount >= 2) {
                    state.status = "guardrail";
                    state.stopReason = `Loop guard stopped ${state.repeatCount + 1} consecutive identical calls to ${action.tool}.`;
                    emitStep({
                      index: state.steps.length + 1,
                      kind: "guard",
                      name: "loop_guard",
                      ok: false,
                      error: state.stopReason,
                      resultPreview: `Identical arguments repeated: ${preview(action.args, 140)}`,
                      timestamp: new Date().toISOString(),
                    });
                    break;
                  }
                  // First repeat: block the duplicate call and tell the model to use the result it already has.
                  const guardMsg = `Loop guard: you already called ${action.tool} with identical arguments. Use the result you already have and choose a different next step.`;
                  emitStep({
                    index: state.steps.length + 1,
                    kind: "guard",
                    name: "loop_guard",
                    ok: false,
                    resultPreview: guardMsg,
                    timestamp: new Date().toISOString(),
                  });
                  state.history.push({
                    role: "tool",
                    name: action.tool,
                    callId: modelOutcome.callId,
                    ok: false,
                    content: JSON.stringify({ error: guardMsg }),
                  });
                  continue;
                }
              }

              const outcome = await callTool(stepIndex, action.tool, action.args);
              state.toolCalls += 1;
              if (outcome.ok) {
                const bench = extractBenchmark(outcome.result);
                if (outcome.name === "benchmark_query" && bench) {
                  if (!state.indexCreated && !state.agentBenchBefore) state.agentBenchBefore = bench;
                  else if (state.indexCreated) state.agentBenchAfter = bench;
                }
                const plan = extractPlan(outcome.result);
                if (outcome.name === "get_query_plan" && plan) {
                  if (state.indexCreated) state.agentPlanAfter = plan;
                }
                if (outcome.name === "create_index" && outcome.mutated) {
                  const rec = outcome.result as { name: string };
                  state.indexCreated = { name: rec.name, sql: String(action.args.sql) };
                }
              } else {
                state.toolErrors += 1;
              }

              emitStep({
                index: state.steps.length + 1,
                kind: "tool",
                name: outcome.name,
                args: outcome.args,
                ok: outcome.ok,
                error: outcome.ok ? undefined : outcome.error,
                durationMs: outcome.durationMs,
                resultPreview: outcome.ok ? preview(outcome.result) : outcome.error,
                fullResult: outcome.ok ? outcome.result : undefined,
                spanId: outcome.spanId,
                timestamp: new Date().toISOString(),
              });

              // The step v1 leaves out: without it the result is only visible in the run log.
              if (feedResults) {
                state.history.push({
                  role: "tool",
                  name: outcome.name,
                  callId: modelOutcome.callId,
                  ok: outcome.ok,
                  content: outcome.ok ? JSON.stringify(outcome.result) : `ERROR: ${outcome.error}`,
                });
              }

              if (stepIndex === maxSteps) {
                state.status = state.status === "completed" ? "completed" : "failed";
                state.stopReason =
                  mode !== "guarded"
                    ? `Step limit reached (${maxSteps} model calls) without a final answer.`
                    : `Step limit reached (${maxSteps} model calls).`;
              }
            }

            if (state.status === "failed" && state.stopReason === "Agent did not finish.") {
              state.stopReason = `Step limit reached (${maxSteps} model calls) without a final answer.`;
            }

            // Closed-loop check: did the run leave the working copy with a verified fix?
            if (state.status === "completed" && state.indexCreated) {
              const afterPlan = queryPlan(db, query.sql).map((r) => r.detail);
              if (!afterPlan.some((d) => d.includes(state.indexCreated!.name))) {
                state.status = "failed";
                state.stopReason = "Reported fix was not used by the query planner.";
              }
            }

            const result = buildResult(state, db, {
              ...ctx,
              dbSizeBefore,
              groundBeforeMs,
              groundRows,
              groundSample,
              groundPlanBefore,
              model: model.canonical,
              engine: `Claude CLI (${model.canonical})`,
            });

            const totalTokens = result.tokensIn + result.tokensOut;
            rootSpan.setAttributes({
              "app.run.status": result.status,
              "app.run.stop_reason": result.stopReason,
              "app.run.model_calls": result.modelCalls,
              "app.run.tool_calls": result.toolCalls,
              "app.run.tool_errors": result.toolErrors,
              "app.run.total_tokens": totalTokens,
              "gen_ai.usage.input_tokens": result.tokensIn,
              "gen_ai.usage.output_tokens": result.tokensOut,
              "app.run.cost_usd": result.costUsd,
              "app.run.grounded": result.grounded,
              "app.run.model_calls_with_tool_results": result.modelCallsWithToolResults,
              "app.run.tool_results_in_context": result.toolResultsInContext,
              "app.evidence.finished": result.evidence?.finished ?? 0,
              "app.evidence.delivered": result.evidence?.delivered ?? 0,
              "app.evidence.original_plan": result.evidence?.originalPlan ? "present" : "missing",
              "app.evidence.gate_blocks": result.gateBlocks ?? 0,
              "app.claims.timings_quoted": result.claimCheck?.timingsQuoted ?? 0,
              "app.claims.timings_matched": result.claimCheck?.timingsMatched ?? 0,
              "app.claims.invented_scans": result.claimCheck?.inventedScans.join(",") || "none",
              "app.guardrail_trips": result.guardrailTrips,
              "app.query.before_ms": groundBeforeMs,
              "app.query.after_ms": result.benchmark.afterMs ?? 0,
              "app.query.speedup": result.benchmark.speedup ?? 0,
              "app.query.index": state.indexCreated?.name ?? "none",
              "app.query.index_used": result.indexUsedAfter,
              "app.db.size_mb_after": result.database.sizeAfterMb,
              "gen_ai.output.messages": JSON.stringify([
                {
                  role: "assistant",
                  parts: [
                    {
                      type: "text",
                      content:
                        state.finalReport?.diagnosis ||
                        `Run ended with status ${result.status}: ${result.stopReason}`,
                    },
                  ],
                },
              ]),
            });

            if (result.status !== "completed") {
              rootSpan.setStatus({ code: 2, message: result.stopReason });
              Sentry.withScope((scope) => {
                scope.setTag("app.mode", mode);
                scope.setTag("app.conversation_id", state.conversationId);
                scope.setTag("app.incident_id", state.incidentId);
                scope.setContext("agent_run", {
                  mode,
                  status: result.status,
                  stopReason: result.stopReason,
                  modelCalls: result.modelCalls,
                  toolCalls: result.toolCalls,
                  totalTokens,
                  costUsd: result.costUsd,
                  guardrailTrips: result.guardrailTrips,
                });
                Sentry.captureException(new Error(`IndexWitness ${mode} run ${result.status}: ${result.stopReason}`));
              });
            } else if (!result.grounded) {
              // Every span in this run is green, so the missing evidence needs its own signal.
              Sentry.withScope((scope) => {
                scope.setLevel("warning");
                scope.setFingerprint(["indexwitness", "answer-missing-evidence"]);
                scope.setTag("app.mode", mode);
                scope.setTag("app.conversation_id", state.conversationId);
                scope.setTag("app.incident_id", state.incidentId);
                scope.setTag("app.query_id", query.id);
                scope.setTag("app.invented_scans", result.claimCheck?.inventedScans.join(",") || "none");
                scope.setContext("evidence", {
                  toolCallsFinished: result.evidence?.finished ?? 0,
                  toolResultsInFinalInput: result.evidence?.delivered ?? 0,
                  originalPlanInFinalInput: result.evidence?.originalPlan ?? false,
                  modelCalls: result.modelCalls,
                  modelCallsWithToolResults: result.modelCallsWithToolResults,
                  toolCalls: result.toolCalls,
                  toolResultsInContext: result.toolResultsInContext,
                  totalTokens,
                  costUsd: result.costUsd,
                });
                scope.setContext("claimed_vs_actual", {
                  claimedDiagnosis: result.finalReport?.diagnosis ?? "",
                  claimedSpeedup: result.finalReport?.speedupNote ?? "",
                  actualPlanBefore: result.planBefore.join("\n"),
                  actualBeforeMs: result.benchmark.beforeMs,
                  actualAfterMs: result.benchmark.afterMs,
                });
                Sentry.captureMessage("Final answer was written without all of its tool results");
              });
            }
            return result;
          }
        );
      });
    });
    return run;
  };

  // Make the in-progress run visible to event listeners, then execute.
  const placeholder: AgentRunResult = {
    id: state.runId,
    mode,
    queryId: query.id,
    engine: `Claude CLI (${model.canonical})`,
    model: model.canonical,
    sentryEnabled: sentryEnabled(),
    traceId: null,
    traceUrl: null,
    conversationId: state.conversationId,
    incidentId: state.incidentId,
    status: "failed",
    stopReason: "running",
    startedAt: state.startedAt,
    finishedAt: "",
    wallMs: 0,
    modelCalls: 0,
    toolCalls: 0,
    toolErrors: 0,
    guardrailTrips: 0,
    tokensIn: 0,
    tokensOut: 0,
    totalTokens: 0,
    costUsd: 0,
    modelCallsWithToolResults: 0,
    toolResultsInContext: 0,
    grounded: false,
    steps: state.steps,
    finalReport: null,
    benchmark: { runs: 5, beforeMs: groundBeforeMs, afterMs: null, speedup: null, rowsReturned: groundRows, sample: groundSample },
    planBefore: groundPlanBefore,
    planAfter: groundPlanBefore,
    indexUsedAfter: false,
    database: { tables: 6, ordersRows: 420_000, sizeBeforeMb: dbSizeBefore, sizeAfterMb: dbSizeBefore },
  };
  resultRef = placeholder;
  onEvent?.({ type: "run_started", run: placeholder });

  let finalResult: AgentRunResult;
  try {
    finalResult = await runBody();
  } catch (err) {
    state.status = "failed";
    state.error = err instanceof Error ? err.message : String(err);
    state.stopReason = `Runner crashed: ${state.error}`;
    finalResult = buildResult(state, db, {
      traceId: null,
      dbSizeBefore,
      groundBeforeMs,
      groundRows,
      groundSample,
      groundPlanBefore,
      model: model.canonical,
      engine: `Claude CLI (${model.canonical})`,
    });
  }

  try {
    db.close();
  } catch {
    // ignore close errors
  }
  await Sentry.flush(5000).catch(() => false);
  saveRun(finalResult);
  onEvent?.({ type: "run_finished", run: finalResult });
  return finalResult;
}
