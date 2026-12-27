/**
 * How often does the claim check miss a wrong explanation?
 * Runs it over planted answers whose correct label is known. No model calls.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { checkClaims } from "../src/agent/claims.js";
import { WORKLOAD, type QueryId } from "../src/db/workload.js";

interface PlantedAnswer {
  id: string;
  query: QueryId;
  kind: "false_scan" | "other_error" | "correct";
  falseTable: string | null;
  diagnosis: string;
  speedupNote: string;
}

const PLANS: Record<QueryId, string[]> = {
  product: ["SEARCH p USING COVERING INDEX idx_products_sku (sku=?)", "SCAN o", "SEARCH i USING INDEX idx_order_items_order_id (order_id=?)"],
  revenue: ["SCAN c", "SEARCH o USING INDEX idx_orders_customer_id (customer_id=?)", "SEARCH i USING INDEX idx_order_items_order_id (order_id=?)"],
};

const file = path.join(import.meta.dirname, "..", "tests", "fixtures", "planted-answers.json");
const answers = JSON.parse(readFileSync(file, "utf8")) as PlantedAnswer[];
const flagged = (a: PlantedAnswer) =>
  (checkClaims({ diagnosis: a.diagnosis, indexSql: "", speedupNote: a.speedupNote }, [], PLANS[a.query], WORKLOAD[a.query].aliases)?.inventedScans.length ?? 0) > 0;

const LABELS = { false_scan: "Invented a table scan", other_error: "Wrong about the plan in another way", correct: "Correct" };
console.log("| Planted answers | Count | Flagged |\n| --- | --- | --- |");
for (const kind of ["false_scan", "other_error", "correct"] as const) {
  const group = answers.filter((a) => a.kind === kind);
  console.log(`| ${LABELS[kind]} | ${group.length} | ${group.filter(flagged).length} |`);
}

if (process.argv.includes("--list")) {
  for (const a of answers) if (flagged(a) !== (a.kind === "false_scan")) console.log(`\n${a.id} [${a.kind}] ${a.diagnosis}\n  ${a.speedupNote}`);
}
