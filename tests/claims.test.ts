import { describe, expect, it } from "vitest";
import { checkClaims, claimedScans, plannedScans } from "../src/agent/claims.js";
import type { RunStep } from "../src/agent/types.js";
import { WORKLOAD } from "../src/db/workload.js";

const ALIASES = WORKLOAD.revenue.aliases;
const PLAN = ["SCAN c", "SEARCH o USING INDEX idx_orders_customer_id (customer_id=?)", "SEARCH i USING INDEX idx_order_items_order_id (order_id=?)"];

const bench = (medianMs: number, ok = true): RunStep => ({
  index: 1,
  kind: "tool",
  name: "benchmark_query",
  ok,
  fullResult: { medianMs, minMs: medianMs - 1, maxMs: medianMs + 1 },
  timestamp: "2026-12-27T00:00:00.000Z",
});

const report = (diagnosis: string, speedupNote = "") => ({ diagnosis, indexSql: "", speedupNote });
const check = (text: string, steps: RunStep[] = [], plan = PLAN) => checkClaims(report(text), steps, plan, ALIASES);

describe("claimedScans", () => {
  it.each([
    ["forcing a full table scan of orders", ["orders"]],
    ["Before: query plan showed a full SCAN on orders with filters applied", ["orders"]],
    ["forcing a full scan/join of order_items for every lookup", ["order_items"]],
    ["query plan showed SCAN on orders (full table scan) with a high median", ["orders"]],
    ["it performed a full table SCAN on customers (c) and only had an index on orders(customer_id)", ["customers"]],
    ["orders had no index covering status, forcing a full scan of customers (SCAN c)", ["customers"]],
    ["a full scan of the entire order_items table", ["order_items"]],
    ["Before: SCAN c + SEARCH o USING INDEX idx_orders_customer_id", ["customers"]],
    ["the database read every row of orders", ["orders"]],
    ["`order_items` was being scanned sequentially", ["order_items"]],
    ["all 1,048,741 line items were read on each run", ["order_items"]],
    ["a full table scan of orders (and customers) for every query", ["orders", "customers"]],
    ["forcing SQLite to scan all orders for each customer and filter by date", []],
    ["Was there a full table scan on orders? No.", []],
    ["No scan of orders was needed", []],
    ["order_items was never scanned", []],
    ["it uses an index rather than a full scan of order_items", []],
    ["an index range scan on orders", []],
    ["SQLite searched all of each customer's orders and re-checked the status", []],
    ["the index seeks order_items rows directly, eliminating the full scan", []],
  ])("%s", (text, expected) => expect(claimedScans(text, ALIASES)).toEqual(expected));
});

it("reads 'instead of scanning x' in a speedup note as a claim about the old plan", () => {
  const note = "The index is used instead of a full scan of orders.";
  expect(claimedScans(note, ALIASES)).toEqual([]);
  expect(claimedScans(note, ALIASES, true)).toEqual(["orders"]);
});

describe("plannedScans", () => {
  it("maps aliases to tables and ignores SEARCH lines", () => {
    expect(plannedScans(PLAN, ALIASES)).toEqual(["customers"]);
    expect(plannedScans(["SCAN order_items", "SCAN o"], ALIASES)).toEqual(["order_items", "orders"]);
  });
});

describe("checkClaims", () => {
  it("returns null without a final answer", () => expect(checkClaims(null, [], PLAN, ALIASES)).toBeNull());

  it("matches rounded timings and rejects invented ones", () => {
    const c = check("From 120 ms to 22.97ms, not 45 ms", [bench(120.24), bench(22.97)]);
    expect(c).toMatchObject({ timingsQuoted: 3, timingsMatched: 2 });
  });

  it("does not accept timings from a failed benchmark", () => {
    expect(check("120 ms", [bench(120, false)])?.timingsMatched).toBe(0);
  });

  it("flags only scans the planner never reported", () => {
    expect(check("A full scan of orders made it slow.")?.inventedScans).toEqual(["orders"]);
    expect(check("A full scan of customers made it slow.")?.inventedScans).toEqual([]);
    expect(check("A full scan of orders made it slow.", [], ["SCAN o"])?.inventedScans).toEqual([]);
  });
});
