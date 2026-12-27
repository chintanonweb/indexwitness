import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRequestedModel } from "../src/agent/claude.js";
import {
  GUARDED_SYSTEM_PROMPT,
  NAIVE_SYSTEM_PROMPT,
  TASK_PROMPT,
  buildUserPrompt,
  renderTranscript,
} from "../src/agent/prompts.js";
import { TOOL_DEFINITIONS } from "../src/agent/tools.js";
import type { HistoryEntry } from "../src/agent/types.js";
import { SLOW_QUERY } from "../src/db/seed.js";

const TASK = "Investigate why the query is slow.";
const ASSISTANT_BENCH_REPLY =
  '{"type":"tool_call","tool":"benchmark_query","args":{"sql":"SELECT 1"},"thought":"Measure first."}';
const ASSISTANT_INDEX_REPLY =
  '{"type":"tool_call","tool":"create_index","args":{"sql":"CREATE INDEX idx_x ON orders(status)"},"thought":"Try the index."}';
const ASSISTANT_FINAL_REPLY = '{"type":"final","thought":"Done.","diagnosis":"Add a composite index."}';

// Sentinels make it unambiguous whether tool output leaked into a prompt.
const SENTINEL_OK = "TOOL_OK_SENTINEL_7f3a";
const SENTINEL_ERROR = "TOOL_ERROR_SENTINEL_91bc";
const SENTINEL_OK_CONTENT = `{"medianMs":12.5,"note":"${SENTINEL_OK}"}`;
const SENTINEL_ERROR_CONTENT = `ERROR: SQLite rejected the index: ${SENTINEL_ERROR}`;

const fullHistory: HistoryEntry[] = [
  { role: "user", content: TASK },
  { role: "assistant", content: ASSISTANT_BENCH_REPLY, callId: "call_1" },
  { role: "tool", name: "benchmark_query", callId: "call_1", ok: true, content: SENTINEL_OK_CONTENT },
  { role: "assistant", content: ASSISTANT_INDEX_REPLY, callId: "call_2" },
  { role: "tool", name: "create_index", callId: "call_2", ok: false, content: SENTINEL_ERROR_CONTENT },
  { role: "assistant", content: ASSISTANT_FINAL_REPLY, callId: "call_3" },
];

const COMPLETION_INSTRUCTION = "Decide the single next action. Reply with the JSON object only.";

const expectedWithToolResults = [
  `TASK:\n${TASK}`,
  `EARLIER ASSISTANT REPLY:\n${ASSISTANT_BENCH_REPLY}`,
  `TOOL RESULT (benchmark_query):\n${SENTINEL_OK_CONTENT}`,
  `EARLIER ASSISTANT REPLY:\n${ASSISTANT_INDEX_REPLY}`,
  `TOOL ERROR (create_index):\n${SENTINEL_ERROR_CONTENT}`,
  `EARLIER ASSISTANT REPLY:\n${ASSISTANT_FINAL_REPLY}`,
].join("\n\n");

const expectedWithoutToolResults = [
  `TASK:\n${TASK}`,
  `EARLIER ASSISTANT REPLY:\n${ASSISTANT_BENCH_REPLY}`,
  `EARLIER ASSISTANT REPLY:\n${ASSISTANT_INDEX_REPLY}`,
  `EARLIER ASSISTANT REPLY:\n${ASSISTANT_FINAL_REPLY}`,
].join("\n\n");

describe("renderTranscript", () => {
  it("includes TASK, assistant replies, and successful and failed tool entries when tool results are on", () => {
    expect(renderTranscript(fullHistory, true)).toBe(expectedWithToolResults);
  });

  it("omits tool results and tool errors completely when tool results are off (v1 behavior)", () => {
    const transcript = renderTranscript(fullHistory, false);
    expect(transcript).toBe(expectedWithoutToolResults);
    expect(transcript).not.toContain("TOOL RESULT");
    expect(transcript).not.toContain("TOOL ERROR");
    expect(transcript).not.toContain(SENTINEL_OK);
    expect(transcript).not.toContain(SENTINEL_ERROR);
    expect(transcript).not.toContain("medianMs");
  });

  it("keeps assistant replies and task text identical in both modes, adding only tool blocks (v2 behavior)", () => {
    const v1 = renderTranscript(fullHistory, false);
    const v2 = renderTranscript(fullHistory, true);
    expect(v2.startsWith(v1.split("\n\n")[0])).toBe(true);
    expect(v1.split("\n\n").every((block) => v2.includes(block))).toBe(true);
    expect(v2.length).toBeGreaterThan(v1.length);
    expect(v2).toContain(SENTINEL_OK);
    expect(v2).toContain(SENTINEL_ERROR);
    expect(v2).toContain(`TOOL RESULT (benchmark_query):\n${SENTINEL_OK_CONTENT}`);
    expect(v2).toContain(`TOOL ERROR (create_index):\n${SENTINEL_ERROR_CONTENT}`);
  });

  it("reports tool entries as results unless ok is explicitly false", () => {
    const entries: HistoryEntry[] = [
      { role: "tool", name: "list_tables", content: "a" },
      { role: "tool", name: "describe_table", ok: true, content: "b" },
      { role: "tool", name: "get_query_plan", ok: undefined, content: "c" },
      { role: "tool", name: "create_index", ok: false, content: "d" },
    ];
    expect(renderTranscript(entries, true)).toBe(
      [
        "TOOL RESULT (list_tables):\na",
        "TOOL RESULT (describe_table):\nb",
        "TOOL RESULT (get_query_plan):\nc",
        "TOOL ERROR (create_index):\nd",
      ].join("\n\n")
    );
  });

  it("renders only tool entries when the history has no user or assistant entries", () => {
    const entries: HistoryEntry[] = [{ role: "tool", name: "list_tables", ok: true, content: "{}" }];
    expect(renderTranscript(entries, true)).toBe("TOOL RESULT (list_tables):\n{}");
    expect(renderTranscript(entries, false)).toBe("");
  });

  it("returns an empty string for an empty history in both modes", () => {
    expect(renderTranscript([], true)).toBe("");
    expect(renderTranscript([], false)).toBe("");
  });
});

describe("buildUserPrompt", () => {
  it("embeds the transcript and appends the completion instruction (tool results off)", () => {
    expect(buildUserPrompt(fullHistory, false)).toBe(`${expectedWithoutToolResults}\n\n${COMPLETION_INSTRUCTION}`);
  });

  it("embeds every tool result and tool error and appends the completion instruction (tool results on)", () => {
    expect(buildUserPrompt(fullHistory, true)).toBe(`${expectedWithToolResults}\n\n${COMPLETION_INSTRUCTION}`);
  });

  it("gives v2 strictly more evidence than v1 for the same history", () => {
    const v1Prompt = buildUserPrompt(fullHistory, false);
    const v2Prompt = buildUserPrompt(fullHistory, true);
    expect(v1Prompt).toContain(`TASK:\n${TASK}`);
    expect(v2Prompt).toContain(`TASK:\n${TASK}`);
    expect(v1Prompt).toContain(ASSISTANT_BENCH_REPLY);
    expect(v2Prompt).toContain(ASSISTANT_BENCH_REPLY);
    expect(v1Prompt).not.toContain("TOOL RESULT (benchmark_query)");
    expect(v1Prompt).not.toContain("TOOL ERROR (create_index)");
    expect(v2Prompt).toContain("TOOL RESULT (benchmark_query)");
    expect(v2Prompt).toContain("TOOL ERROR (create_index)");
    // Rule 7 of the guarded prompt depends on the model seeing error text like this.
    expect(v2Prompt).toContain("SQLite rejected the index");
  });

  it("produces the same prompt in both modes when no tool entries exist", () => {
    const entries = fullHistory.filter((entry) => entry.role !== "tool");
    const v1Prompt = buildUserPrompt(entries, false);
    const v2Prompt = buildUserPrompt(entries, true);
    expect(v1Prompt).toBe(v2Prompt);
    expect(v1Prompt).toBe(`${expectedWithoutToolResults}\n\n${COMPLETION_INSTRUCTION}`);
  });

  it("handles an empty history by asking for the next action only", () => {
    expect(buildUserPrompt([], false)).toBe(`\n\n${COMPLETION_INSTRUCTION}`);
    expect(buildUserPrompt([], true)).toBe(`\n\n${COMPLETION_INSTRUCTION}`);
  });
});

describe("prompt constants", () => {
  it("TASK_PROMPT embeds the exact slow query under SQL_UNDER_INVESTIGATION", () => {
    expect(TASK_PROMPT).toContain(`SQL_UNDER_INVESTIGATION:\n${SLOW_QUERY}\n\n`);
    expect(TASK_PROMPT.startsWith("Investigate why the following SQLite query is slow")).toBe(true);
    expect(TASK_PROMPT).toContain("disposable copy of the production database");
    expect(TASK_PROMPT).toContain("verified index fix");
  });

  it("both system prompts start with the same protocol header and full tool catalog", () => {
    const catalog = TOOL_DEFINITIONS.map((t) => `- ${t.name}(${t.params}): ${t.description}`).join("\n");
    for (const prompt of [NAIVE_SYSTEM_PROMPT, GUARDED_SYSTEM_PROMPT]) {
      expect(prompt).toContain("Reply with EXACTLY ONE JSON object and nothing else (no markdown fences, no commentary):");
      expect(prompt).toContain('{"type":"tool_call","tool":"<tool name>","args":{...},"thought":"<one short sentence>"}');
      expect(prompt).toContain(
        '{"type":"final","thought":"<one short sentence>","diagnosis":"<root cause>","index_sql":"CREATE INDEX ...","speedup_note":"<before vs after>"}'
      );
      expect(prompt).toContain(catalog);
    }
    const naiveHeader = NAIVE_SYSTEM_PROMPT.slice(0, NAIVE_SYSTEM_PROMPT.indexOf("\n\nUse the tools"));
    const guardedHeader = GUARDED_SYSTEM_PROMPT.slice(0, GUARDED_SYSTEM_PROMPT.indexOf("\n\nRules:"));
    expect(naiveHeader).toBe(guardedHeader);
    expect(naiveHeader).toContain(catalog);
  });

  it("only the guarded (v2) prompt carries the evidence checklist and loop guard", () => {
    expect(NAIVE_SYSTEM_PROMPT).not.toContain("Rules:");
    expect(NAIVE_SYSTEM_PROMPT).not.toContain("Never repeat a tool call that already succeeded with identical arguments.");
    expect(NAIVE_SYSTEM_PROMPT).not.toContain("Finish only after you have:");
    expect(GUARDED_SYSTEM_PROMPT).toContain("\n\nRules:\n1. Use the real database tools for every claim.");
    expect(GUARDED_SYSTEM_PROMPT).toContain("3. Run get_query_plan on the exact SQL_UNDER_INVESTIGATION before changing anything.");
    expect(GUARDED_SYSTEM_PROMPT).toContain("5. Create ONE index that targets the predicate and join columns the plan is missing.");
    expect(GUARDED_SYSTEM_PROMPT).toContain("7. If a tool returns an error, read the message and adjust. Never repeat a tool call that already succeeded with identical arguments.");
    expect(GUARDED_SYSTEM_PROMPT).toContain(
      "8. Finish only after you have: a before benchmark, an after benchmark, and an after plan that names your new index."
    );
    expect(GUARDED_SYSTEM_PROMPT.length).toBeGreaterThan(NAIVE_SYSTEM_PROMPT.length);
    expect(GUARDED_SYSTEM_PROMPT).not.toBe(NAIVE_SYSTEM_PROMPT);
  });
});

describe("getRequestedModel", () => {
  let originalModel: string | undefined;

  beforeEach(() => {
    originalModel = process.env.CLAUDE_MODEL;
    delete process.env.CLAUDE_MODEL;
  });

  afterEach(() => {
    if (originalModel === undefined) {
      delete process.env.CLAUDE_MODEL;
    } else {
      process.env.CLAUDE_MODEL = originalModel;
    }
  });

  it("defaults to the sonnet alias when CLAUDE_MODEL is unset", () => {
    expect(getRequestedModel()).toEqual({ alias: "sonnet", canonical: "claude-sonnet-5" });
  });

  it("falls back to sonnet when CLAUDE_MODEL is an empty string", () => {
    process.env.CLAUDE_MODEL = "";
    expect(getRequestedModel()).toEqual({ alias: "sonnet", canonical: "claude-sonnet-5" });
  });

  it.each([
    ["sonnet", "claude-sonnet-5"],
    ["haiku", "claude-haiku-4-5"],
    ["opus", "claude-opus-5"],
  ])("maps the %s alias to canonical model %s", (alias, canonical) => {
    process.env.CLAUDE_MODEL = alias;
    expect(getRequestedModel()).toEqual({ alias, canonical });
  });

  it("passes a full model id through as both alias and canonical name", () => {
    process.env.CLAUDE_MODEL = "claude-opus-4-1-20250805";
    expect(getRequestedModel()).toEqual({
      alias: "claude-opus-4-1-20250805",
      canonical: "claude-opus-4-1-20250805",
    });
  });

  it("does not rewrite unknown aliases or change their case", () => {
    process.env.CLAUDE_MODEL = "Haiku";
    expect(getRequestedModel()).toEqual({ alias: "Haiku", canonical: "Haiku" });
  });

  it("reads CLAUDE_MODEL at call time, not at import time", () => {
    const first = getRequestedModel();
    process.env.CLAUDE_MODEL = "haiku";
    const second = getRequestedModel();
    process.env.CLAUDE_MODEL = "opus";
    const third = getRequestedModel();
    delete process.env.CLAUDE_MODEL;
    const fourth = getRequestedModel();

    expect(first).toEqual({ alias: "sonnet", canonical: "claude-sonnet-5" });
    expect(second).toEqual({ alias: "haiku", canonical: "claude-haiku-4-5" });
    expect(third).toEqual({ alias: "opus", canonical: "claude-opus-5" });
    expect(fourth).toEqual({ alias: "sonnet", canonical: "claude-sonnet-5" });
  });
});
