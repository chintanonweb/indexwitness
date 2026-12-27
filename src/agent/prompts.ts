import { SLOW_QUERY } from "../db/seed.js";
import { TOOL_DEFINITIONS } from "./tools.js";
import type { HistoryEntry } from "./types.js";

export function buildTaskPrompt(sql: string): string {
  return `Investigate why the following SQLite query is slow and make it faster.

SQL_UNDER_INVESTIGATION:
${sql}

You are working against a disposable copy of the production database. Your goal is to end with a verified index fix: find the root cause in the real query plan, create the right index on the working copy, and prove the improvement with a real benchmark.`;
}

export const TASK_PROMPT = buildTaskPrompt(SLOW_QUERY);

function toolCatalog(): string {
  return TOOL_DEFINITIONS.map((t) => `- ${t.name}(${t.params}): ${t.description}`).join("\n");
}

const COMMON_HEADER = `You are IndexWitness, an autonomous database performance engineer.
You work in a loop. Each turn you either call one tool or finish.

Reply with EXACTLY ONE JSON object and nothing else (no markdown fences, no commentary):
- Tool call: {"type":"tool_call","tool":"<tool name>","args":{...},"thought":"<one short sentence>"}
- Finish:    {"type":"final","thought":"<one short sentence>","diagnosis":"<root cause>","index_sql":"CREATE INDEX ...","speedup_note":"<before vs after>"}

Available tools:
`;

/** v1 prompt: the first, minimal version. No loop guard, no verification checklist. */
export const NAIVE_SYSTEM_PROMPT = `${COMMON_HEADER}${toolCatalog()}

Use the tools to examine the database, then report the index that fixes the slow query.`;

/** v2 prompt: same model and tools, with an explicit evidence checklist. */
export const GUARDED_SYSTEM_PROMPT = `${COMMON_HEADER}${toolCatalog()}

Rules:
1. Use the real database tools for every claim. Never guess table names, columns, timings, or plans.
2. Start by listing tables and inspecting the schema of every table used by SQL_UNDER_INVESTIGATION.
3. Run get_query_plan on the exact SQL_UNDER_INVESTIGATION before changing anything.
4. Benchmark the exact SQL_UNDER_INVESTIGATION before creating an index.
5. Create ONE index that targets the predicate and join columns the plan is missing. Let the database validate it.
6. After creating the index, run get_query_plan again to confirm the planner uses it, and benchmark the exact query again.
7. If a tool returns an error, read the message and adjust. Never repeat a tool call that already succeeded with identical arguments.
8. Finish only after you have: a before benchmark, an after benchmark, and an after plan that names your new index.`;

export function renderTranscript(entries: HistoryEntry[], includeToolResults: boolean): string {
  const blocks: string[] = [];
  for (const entry of entries) {
    if (entry.role === "user") {
      blocks.push(`TASK:\n${entry.content}`);
    } else if (entry.role === "assistant") {
      blocks.push(`EARLIER ASSISTANT REPLY:\n${entry.content}`);
    } else if (entry.role === "tool") {
      if (!includeToolResults) continue;
      const header = entry.ok === false ? `TOOL ERROR (${entry.name})` : `TOOL RESULT (${entry.name})`;
      blocks.push(`${header}:\n${entry.content}`);
    }
  }
  return blocks.join("\n\n");
}

export function buildUserPrompt(entries: HistoryEntry[], includeToolResults: boolean): string {
  const transcript = renderTranscript(entries, includeToolResults);
  return `${transcript}\n\nDecide the single next action. Reply with the JSON object only.`;
}
