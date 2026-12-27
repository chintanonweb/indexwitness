import type { ClaimCheck, FinalReport, RunStep } from "./types.js";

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

// How answers name tables in prose, longest first so "order items" is not read as "order".
const TABLE_NAMES: [string, string][] = [
  ["order_items", "order_items|order[ -]items?|line[ -]items?|order[ -]lines?|item rows?"],
  ["orders", "orders|order(?=\\s+(?:rows?|records?|table|in the)\\b)"],
  ["customers", "customers|customer(?=\\s+(?:rows?|records?|table)\\b)"],
  ["products", "products|product(?=\\s+(?:rows?|records?|table)\\b)"],
  ["shipments", "shipments"],
  ["refunds", "refunds"],
];
const NAME = `(?:${TABLE_NAMES.map(([, words]) => words).join("|")})`;
// Not a column ("orders.status") and not an index ("the orders index").
const TABLE = `[\`"']?(${NAME}|\\b[a-z](?=[\`"'\\s,.)]))\\b[\`"']?(?!\\.\\w|\\s+index)(?:\\s*\\(\\w\\))?(?:\\s+(?:table|rows?|records?))*`;
const NUMBER = "(?:(?:roughly|about|around|nearly|over|some)\\s+)?[\\d,.]+\\s*(?:k|m|million)?\\+?|(?:a\\s+)?million(?:-plus|-row)?";
const WHOLE = "all|every|each|any|entire|whole|complete|full";
const FILLER = `(?:(?:the|a|its|their|of|one of|single|big|large|rows? (?:in|of|from)|records? (?:in|of|from)|${WHOLE}|${NUMBER})\\s+)*`;
const ALL_OF = `(?=(?:\\w+\\s+){0,3}?(?:${WHOLE}|[\\d,.]+(?:k|m)?|million\\S*)\\s)${FILLER}`;
const READ = "(?:read|walk|sweep|swept|comb|plow|plough|churn|load|inspect|examin|visit|enumerat|check|look|go|went|travers|pass|process|touch|fetch|iterat|crawl|step|run|ran)(?:e?d|e?s|ing|e|t)?";
const SCANNED = "(?:table-)?scan(?:s|ned|ning)?";
const THROUGH = "(?:\\s+(?:through|over|at|across|into))?";
const IN_FULL =
  "(?:in full|fully|completely|entirely|sequentially|exhaustively|in (?:its|their) entirety|(?:from )?(?:top to bottom|start to finish|beginning to end|end to end|front to back)|one (?:after another|by one)|row by row|without (?:using )?an index)";
const SWEEP_WORD = "(?:full|complete|entire|exhaustive|sequential|linear|brute-force|end-to-end|whole|blind)";
const BE = "(?:is|are|was|were|be|been|being|gets?|got|had to be|has to be|have to be)";

const CLAIMS = [
  // a full scan of orders, SCAN on orders, a table scan over the entire orders table
  `(?:${SWEEP_WORD}[- ]*)?(?:table[- ])?\\bscans?(?:/joins?)?\\s+(?:of|on|over|across|through)\\s+${FILLER}${TABLE}`,
  // a complete read of the products table, a brute-force sweep across order_items
  `\\b${SWEEP_WORD}\\s+(?:table\\s+)?(?:read|pass|sweep|walk|traversal|search|crawl)\\s+(?:of|on|over|across|through)\\s+${FILLER}${TABLE}`,
  // the full orders scan, the customers table scan
  `${TABLE}\\s+(?:full\\s+)?(?:table[- ])?scans?\\b`,
  // scanned orders, scan the entire orders table
  `\\b${SCANNED}${THROUGH}\\s+${FILLER}${TABLE}`,
  // read all 420,000 orders, combed through the complete order_items table
  `\\b${READ}${THROUGH}\\s+${ALL_OF}${TABLE}`,
  // plowing through orders top to bottom, reading the order items table in full
  `\\b${READ}${THROUGH}\\s+${FILLER}${TABLE}[^.;]{0,45}?\\b${IN_FULL}\\b`,
  // orders was scanned, order_items is being scanned sequentially
  `${TABLE}\\s+(?:\\w+\\s+){0,2}?${BE}\\s+(?:being\\s+|fully\\s+|completely\\s+)*(?:table-)?scanned\\b`,
  // products was read in full
  `${TABLE}\\s+(?:\\w+\\s+){0,2}?${BE}\\s+(?:being\\s+)?(?:${IN_FULL}\\s+)?${READ}\\s+${IN_FULL}\\b`,
  // every order had to be inspected, all 1,048,741 line items were read
  `\\b(?:${WHOLE})\\s+${FILLER}${TABLE}[^.;,]{0,40}?\\b${BE}\\s+(?:\\w+ly\\s+)?${READ}\\b`,
  // the join to order_items was handled as a full table scan
  `${TABLE}[^.;]{0,40}?\\b(?:as|by|via|with|using|through)\\s+a\\s+${SWEEP_WORD}\\s+(?:table\\s+)?scan\\b(?!\\s+(?:of|on|over|across)\\b)`,
  // two tables were read in their entirety, orders and order_items
  `\\btables\\s+${BE}\\s+(?:${READ}|scanned)\\s+${IN_FULL}\\s*[,:]\\s+${FILLER}${TABLE}`,
].map((source) => new RegExp(source, "gi"));

// "a full scan of orders (and customers)", "both orders and order_items"
const ALSO = new RegExp(`^\\s*(?:,|/)?\\s*\\(?(?:and|plus|as well as)\\s+(?:also\\s+)?${FILLER}${TABLE}(?=\\s*(?:[).,;:]|$|for\\b|to\\b|with\\b|just\\b|on every\\b))`, "i");
const SO_DOES = new RegExp(`^\\s*,?\\s*(?:and\\s+)?(?:so|as)\\s+(?:does|do|did|is|are|was|were)\\s+${FILLER}${TABLE}`, "i");
// "scan all orders for each customer" is an index lookup per customer, not a table scan.
const PER_ROW = /^\s*(?:for|per|of|belonging to)\s+(?:each|every|a|an|that|the|one|given)?\s*(?:\w+\s+)?(?:customer|product|sku)\b/i;
// The scan is denied, only imagined, or reads an index range.
const DENIED =
  /\b(?:no|not|never|nor|neither|without|isn't|wasn't|aren't|weren't|doesn't|didn't|might (?:suspect|expect|think|assume|guess)|would (?:suspect|expect|assume)|index|range|covering|partial|row)\s+(?:\w+\s+){0,3}$/i;
const DENIED_INSIDE = /\b(?:not|never|no longer needs?|isn't|wasn't|aren't|weren't)\b/i;
const DENIED_AFTER = /^[^.;]{0,30}?\b(?:is|was|are|were)\s+(?:avoided|unnecessary|not needed|never needed)\b/i;
const INSTEAD = /\b(?:rather than|instead of)\s+(?:\w+\s+){0,3}$/i;

function toTable(name: string, aliases: Record<string, string>): string | null {
  const key = name.toLowerCase();
  if (aliases[key]) return aliases[key];
  return TABLE_NAMES.find(([, words]) => new RegExp(`^(?:${words.replace(/\(\?=.*?\\b\)/g, "")})$`, "i").test(key))?.[0] ?? null;
}

/**
 * Tables the text says were read in full. Scans that name no table are ignored.
 * In a speedup note, "instead of scanning orders" describes the old plan. In a diagnosis it does not.
 */
export function claimedScans(text: string, aliases: Record<string, string>, describesFix = false): string[] {
  const found = new Set<string>();
  for (const sentence of text.split(/(?<=[.!?;])\s+|\n+/)) {
    if (sentence.trim().endsWith("?")) continue;
    for (const claim of CLAIMS) {
      for (const match of sentence.matchAll(claim)) {
        const before = sentence.slice(0, match.index);
        const after = sentence.slice(match.index + match[0].length);
        if (DENIED.test(before) || DENIED_INSIDE.test(match[0]) || DENIED_AFTER.test(after) || PER_ROW.test(after)) continue;
        if (!describesFix && INSTEAD.test(before)) continue;
        for (const name of [match[1], ALSO.exec(after)?.[1], SO_DOES.exec(after)?.[1]]) {
          const table = name ? toTable(name, aliases) : null;
          if (table) found.add(table);
        }
      }
    }
  }
  return [...found];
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
  const claimed = [...new Set([...claimedScans(report.diagnosis, aliases), ...claimedScans(report.speedupNote ?? "", aliases, true)])];
  const real = plannedScans(planBefore, aliases);
  return {
    timingsQuoted: quoted.length,
    timingsMatched: quoted.filter((q) => measured.some((m) => sameTiming(q, m))).length,
    claimedScans: claimed,
    inventedScans: claimed.filter((t) => !real.includes(t)),
  };
}
