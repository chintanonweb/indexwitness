import { describe, expect, it } from "vitest";
import { trimToolResults } from "../src/agent/runner.js";
import type { HistoryEntry } from "../src/agent/types.js";

const history: HistoryEntry[] = [
  { role: "user", content: "task" },
  ...[1, 2, 3, 4].flatMap((n): HistoryEntry[] => [
    { role: "assistant", content: `call ${n}` },
    { role: "tool", content: `result ${n}` },
  ]),
];

describe("trimToolResults", () => {
  it("keeps the newest results in order and every other message", () => {
    const kept = trimToolResults(history, 2);
    expect(kept.filter((e) => e.role === "tool").map((e) => e.content)).toEqual(["result 3", "result 4"]);
    expect(kept.filter((e) => e.role !== "tool")).toHaveLength(5);
  });

  it("keeps the first result of a pinned tool as well as the newest results", () => {
    const named: HistoryEntry[] = ["list_tables", "get_query_plan", "create_index", "get_query_plan", "benchmark_query"].map((name, i) => ({
      role: "tool",
      name,
      content: `result ${i}`,
    }));
    expect(trimToolResults(named, 1, ["get_query_plan"]).map((e) => e.content)).toEqual(["result 1", "result 4"]);
    expect(trimToolResults(named, 1, ["describe_table"]).map((e) => e.content)).toEqual(["result 4"]);
  });

  it("changes nothing when there is nothing to drop, and never edits its input", () => {
    expect(trimToolResults(history, 9)).toEqual(history);
    trimToolResults(history, 0);
    expect(history).toHaveLength(9);
  });
});
