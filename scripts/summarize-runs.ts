import { loadRuns } from "../src/agent/history.js";
import { WORKLOAD } from "../src/db/workload.js";
import { AGENT_MODES, type AgentMode, type AgentRunResult } from "../src/agent/types.js";

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

const all = loadRuns();
let runs: AgentRunResult[] = [];

function row(label: string, pick: (r: AgentRunResult) => number | null | undefined, digits: number): string {
  const cell = (mode: AgentMode) => {
    const values = runs.filter((r) => r.mode === mode).map(pick).filter((v): v is number => typeof v === "number");
    if (values.length === 0) return "n/a";
    const f = (n: number) => n.toFixed(digits);
    return `${f(median(values))} (${f(Math.min(...values))} to ${f(Math.max(...values))})`;
  };
  return `| ${label} | ${AGENT_MODES.map(cell).join(" | ")} |`;
}

function count(label: string, test: (r: AgentRunResult) => boolean): string {
  const cell = (mode: AgentMode) => {
    const group = runs.filter((r) => r.mode === mode);
    return group.length === 0 ? "n/a" : `${group.filter(test).length} of ${group.length}`;
  };
  return `| ${label} | ${AGENT_MODES.map(cell).join(" | ")} |`;
}

console.log("Median (min to max) over every run in data/runs.json");
for (const query of Object.values(WORKLOAD)) {
  runs = all.filter((r) => (r.queryId ?? "revenue") === query.id);
  if (runs.length === 0) continue;
  console.log(`\n## ${query.label} (${query.id})\n`);
  console.log("| | v1 naive | v1 + feedback | trimmed | trimmed + pinned | trimmed + gate | v2 guarded |\n| --- | --- | --- | --- | --- | --- | --- |");
  console.log(count("Runs completed", (r) => r.status === "completed"));
  console.log(count("Index used by the planner", (r) => r.indexUsedAfter));
  console.log(count("Answer quotes a measured timing", (r) => (r.claimCheck?.timingsMatched ?? 0) > 0));
  console.log(count("Answer reports a table scan that never happened", (r) => (r.claimCheck?.inventedScans.length ?? 0) > 0));
  console.log(row("Model calls", (r) => r.modelCalls, 0));
  console.log(row("Model calls that saw a tool result", (r) => r.modelCallsWithToolResults, 0));
  console.log(row("Tool results in the final input", (r) => r.evidence?.delivered, 0));
  console.log(row("Tool calls", (r) => r.toolCalls, 0));
  console.log(row("Tool errors", (r) => r.toolErrors, 0));
  console.log(row("Guard trips", (r) => r.guardrailTrips, 0));
  console.log(row("Total tokens", (r) => r.totalTokens, 0));
  console.log(row("Cost (USD)", (r) => r.costUsd, 4));
  console.log(row("Wall time (s)", (r) => r.wallMs / 1000, 1));
  console.log(row("Query before (ms)", (r) => r.benchmark.beforeMs, 2));
  console.log(row("Query after (ms)", (r) => r.benchmark.afterMs, 2));
  console.log(row("Speedup (x)", (r) => r.benchmark.speedup, 2));
}

console.log("\nPer run");
for (const r of all) {
  const c = r.claimCheck;
  console.log(
    `${r.id}  ${(r.queryId ?? "revenue").padEnd(7)}  ${r.mode.padEnd(8)}  ${r.benchmark.speedup}x  $${r.costUsd}  timings ${c?.timingsMatched ?? "?"}/${c?.timingsQuoted ?? "?"}  invented=${c?.inventedScans.join(",") || "none"}  ${r.finalReport?.indexSql ?? "no index"}`
  );
}
