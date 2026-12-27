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

  it("changes nothing when there is nothing to drop, and never edits its input", () => {
    expect(trimToolResults(history, 9)).toEqual(history);
    trimToolResults(history, 0);
    expect(history).toHaveLength(9);
  });
});
