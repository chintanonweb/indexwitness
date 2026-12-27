import type { ClaimCheck, FinalReport, RunStep } from "./types.js";

const TABLES = ["customers", "products", "orders", "order_items", "shipments", "refunds"];

/** Timings are often rounded in prose, so accept 2% or half a millisecond. */
function sameTiming(claimed: number, measured: number): boolean {
  return Math.abs(claimed - measured) <= Math.max(0.5, measured * 0.02);
}

function quotedTimings(text: string): number[] {
  return [...text.matchAll(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*(?:ms\b|milliseconds?\b)/gi)].map((m) => Number(m[1].replace(/,/g, "")));
}

function measuredTimings(steps: RunStep[]): number[] {
  const out: number[] = [];
  for (const step of steps) {
    if (step.kind !== "tool" || step.name !== "benchmark_query" || !step.ok) continue;
    const result = step.fullResult as Record<string, unknown> | undefined;
    for (const key of ["medianMs", "minMs", "maxMs"]) {
      if (typeof result?.[key] === "number") out.push(result[key]);
    }
  }
  return out;
}

// "full scan of x", "full table scan/join of x" or "SCAN on x". The table must be named.
const SCAN_PHRASE =
  /(?:\bfull(?:[ -]table)?[ -]scans?(?:\/joins?)?|\bSCAN)\s+(?:of|on|over)\s+(?:the\s+|all\s+|entire\s+)*[`"]?(\w+)/gi;

function toTable(name: string, aliases: Record<string, string>): string | null {
  const key = name.toLowerCase();
  return aliases[key] ?? (TABLES.includes(key) ? key : null);
}

/** Tables the text says were read in full. Scans that name no table are ignored. */
export function claimedScans(text: string, aliases: Record<string, string>): string[] {
  const tables = [...text.matchAll(SCAN_PHRASE)].map((match) => toTable(match[1], aliases));
  return [...new Set(tables.filter((t): t is string => t !== null))];
}

/** Tables with a SCAN line in EXPLAIN QUERY PLAN. */
export function plannedScans(plan: string[], aliases: Record<string, string>): string[] {
  const found = plan.map((line) => /^SCAN (\w+)/i.exec(line)?.[1]).map((name) => (name ? toTable(name, aliases) : null));
  return [...new Set(found.filter((t): t is string => t !== null))];
}

/**
 * Compare the final answer with what the tools and the planner returned.
 * Plain string and number checks: no model takes part.
 */
export function checkClaims(
  report: FinalReport | null,
  steps: RunStep[],
  planBefore: string[],
  aliases: Record<string, string>
): ClaimCheck | null {
  if (!report) return null;
  const text = `${report.diagnosis}\n${report.speedupNote ?? ""}`;
  const quoted = quotedTimings(text);
  const measured = measuredTimings(steps);
  const claimed = claimedScans(text, aliases);
  const real = plannedScans(planBefore, aliases);
  return {
    timingsQuoted: quoted.length,
    timingsMatched: quoted.filter((q) => measured.some((m) => sameTiming(q, m))).length,
    claimedScans: claimed,
    inventedScans: claimed.filter((t) => !real.includes(t)),
  };
}
