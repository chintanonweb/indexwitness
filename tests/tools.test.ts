import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { DatabaseSync: DatabaseSyncImpl } = require("node:sqlite");
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TOOL_DEFINITIONS, TOOL_NAMES, ToolError, executeTool } from "../src/agent/tools.js";
import {
  benchmarkQuery,
  describeTable,
  listIndexes,
  listTables,
  queryPlan,
  runSelect,
  validateIndexSql,
  type BenchmarkResult,
} from "../src/db/queries.js";

const CUSTOMER_COUNT = 200;
const ORDER_COUNT = 6_000;
const ITEM_COUNT = ORDER_COUNT * 2;

const NOT_INDEX_ERROR = "Only CREATE INDEX statements are allowed (no triggers, views, or table changes).";
const SINGLE_STATEMENT_ERROR = "Only a single statement is allowed.";
const DISALLOWED_KEYWORD_ERROR = "Statement contains a disallowed keyword.";

// Same shape as the production SLOW_QUERY, with a narrower date window so the
// small fixture still produces a selective predicate.
const SLOW_QUERY_FIXTURE = `SELECT c.region,
       COUNT(DISTINCT o.id) AS orders,
       ROUND(SUM(i.quantity * i.unit_price_cents) / 100.0, 2) AS revenue
FROM orders o
JOIN customers c ON c.id = o.customer_id
JOIN order_items i ON i.order_id = o.id
WHERE o.status = 'paid'
  AND o.created_at >= '2026-09-01'
  AND o.created_at < '2026-11-01'
  AND c.region = 'EU'
GROUP BY c.region
ORDER BY revenue DESC;`;

const COUNT_QUERY = "SELECT COUNT(*) AS n FROM orders";

// Deterministic result of SLOW_QUERY_FIXTURE on the fixture built below.
const EXPECTED_SLOW_ROW = { region: "EU", orders: 75, revenue: 12804.95 };

interface ListTablesResult {
  tables: { table: string; rows: number }[];
}

interface PlanResult {
  plan: string[];
}

interface CreateIndexResult {
  name: string;
  table: string;
  durationMs: number;
  dbSizeMb: number;
}

interface Fixture {
  db: DatabaseSync;
  dir: string;
  file: string;
}

const REGIONS = ["EU", "NA", "APAC", "LATAM", "MEA"];
// "paid" appears 3 of 8 times; the (id * 5 + 3) % 8 walk spreads those over the year.
const STATUSES = ["paid", "paid", "pending", "refunded", "cancelled", "paid", "cancelled", "pending"];
const DAY_MS = 24 * 3600 * 1000;
const YEAR_MS = 365 * DAY_MS;

function iso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** Build a small, fully deterministic SQLite database in a fresh temp directory. */
function createFixtureDb(): Fixture {
  const dir = mkdtempSync(path.join(os.tmpdir(), "indexwitness-test-"));
  const file = path.join(dir, "fixture.db");
  const db = new DatabaseSyncImpl(file);
  db.exec("PRAGMA journal_mode = OFF;");
  db.exec(`
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      region TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      total_cents INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL
    );
    CREATE INDEX idx_orders_customer_id ON orders(customer_id);
    CREATE INDEX idx_order_items_order_id ON order_items(order_id);
  `);

  const base = Date.UTC(2026, 0, 1);
  db.exec("BEGIN");
  const insertCustomer = db.prepare("INSERT INTO customers (id, name, region, created_at) VALUES (?, ?, ?, ?)");
  for (let id = 1; id <= CUSTOMER_COUNT; id++) {
    insertCustomer.run(
      id,
      `Customer ${id}`,
      REGIONS[(id - 1) % REGIONS.length],
      iso(base + ((id * 7) % 365) * DAY_MS)
    );
  }
  const insertOrder = db.prepare(
    "INSERT INTO orders (id, customer_id, status, total_cents, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const insertItem = db.prepare(
    "INSERT INTO order_items (id, order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?, ?)"
  );
  let itemId = 1;
  for (let id = 1; id <= ORDER_COUNT; id++) {
    const createdAt = base + Math.floor((id * YEAR_MS) / ORDER_COUNT);
    const status = STATUSES[(id * 5 + 3) % STATUSES.length];
    insertOrder.run(id, ((id * 37) % CUSTOMER_COUNT) + 1, status, 1000 + id, iso(createdAt), iso(createdAt + DAY_MS));
    insertItem.run(itemId++, id, (id % 150) + 1, 1 + (id % 3), 500 + id);
    insertItem.run(itemId++, id, ((id * 7) % 150) + 1, 1 + (id % 2), 700 + id);
  }
  db.exec("COMMIT");

  return { db, dir, file };
}

function removeFixture(fixture: Fixture): void {
  fixture.db.close();
  rmSync(fixture.dir, { recursive: true, force: true });
}

/** Run a test against its own throwaway database so create_index cannot leak state. */
async function withFreshDb<T>(fn: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const fixture = createFixtureDb();
  try {
    return await fn(fixture.db);
  } finally {
    removeFixture(fixture);
  }
}

/** Await a promise that must reject and return the rejection reason for inspection. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("Expected the promise to reject, but it resolved.");
}

describe("tool definitions", () => {
  it("exposes a unique name, description, and params string for every supported tool", () => {
    expect(TOOL_NAMES).toEqual(["list_tables", "describe_table", "get_query_plan", "benchmark_query", "create_index"]);
    expect(new Set(TOOL_NAMES).size).toBe(TOOL_NAMES.length);
    for (const def of TOOL_DEFINITIONS) {
      expect(def.description.length).toBeGreaterThan(10);
      expect(def.params.length).toBeGreaterThan(0);
    }
  });
});

describe("executeTool on a temp SQLite fixture", () => {
  let fixture: Fixture;
  let db: DatabaseSync;

  beforeAll(() => {
    fixture = createFixtureDb();
    db = fixture.db;
  });

  afterAll(() => {
    removeFixture(fixture);
  });

  describe("list_tables", () => {
    it("lists every table in name order with its row count and does not mutate", async () => {
      const outcome = await executeTool(db, "list_tables", {});
      expect(outcome.name).toBe("list_tables");
      expect(outcome.args).toEqual({});
      expect(outcome.mutated).toBe(false);
      expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
      expect(outcome.result).toEqual({
        tables: [
          { table: "customers", rows: CUSTOMER_COUNT },
          { table: "order_items", rows: ITEM_COUNT },
          { table: "orders", rows: ORDER_COUNT },
        ],
      });
    });

    it.each([
      ["null", null],
      ["undefined", undefined],
      ["an empty array", []],
      ["an array of strings", ["orders"]],
      ["a string", "orders"],
      ["a number", 42],
    ])("treats non-object rawArgs (%s) as empty arguments", async (_label, rawArgs) => {
      const outcome = await executeTool(db, "list_tables", rawArgs);
      expect(outcome.args).toEqual({});
      expect((outcome.result as ListTablesResult).tables).toHaveLength(3);
    });

    it("omits SQLite internal tables such as sqlite_sequence", async () => {
      await withFreshDb(async (freshDb) => {
        freshDb.exec(
          "CREATE TABLE counters (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT); INSERT INTO counters(name) VALUES ('a');"
        );
        expect(listTables(freshDb)).not.toContain("sqlite_sequence");
        const outcome = await executeTool(freshDb, "list_tables", {});
        const tables = (outcome.result as ListTablesResult).tables;
        expect(tables.map((t) => t.table)).toEqual(["counters", "customers", "order_items", "orders"]);
        expect(tables.some((t) => t.table.startsWith("sqlite_"))).toBe(false);
      });
    });
  });

  describe("describe_table", () => {
    it("returns columns, existing indexes, and the row count for orders", async () => {
      const outcome = await executeTool(db, "describe_table", { table: "orders" });
      expect(outcome.name).toBe("describe_table");
      expect(outcome.args).toEqual({ table: "orders" });
      expect(outcome.mutated).toBe(false);
      expect(outcome.result).toEqual({
        name: "orders",
        rows: ORDER_COUNT,
        columns: [
          { name: "id", type: "INTEGER", pk: true },
          { name: "customer_id", type: "INTEGER", pk: false },
          { name: "status", type: "TEXT", pk: false },
          { name: "total_cents", type: "INTEGER", pk: false },
          { name: "created_at", type: "TEXT", pk: false },
          { name: "updated_at", type: "TEXT", pk: false },
        ],
        indexes: [
          {
            name: "idx_orders_customer_id",
            sql: "CREATE INDEX idx_orders_customer_id ON orders(customer_id)",
          },
        ],
      });
    });

    it("reports an empty index list for a table without explicit indexes", async () => {
      const outcome = await executeTool(db, "describe_table", { table: "customers" });
      const info = outcome.result as { name: string; rows: number; indexes: unknown[] };
      expect(info.name).toBe("customers");
      expect(info.rows).toBe(CUSTOMER_COUNT);
      expect(info.indexes).toEqual([]);
    });

    it("lists each explicit index on a table sorted by name", async () => {
      const info = describeTable(db, "order_items");
      expect(info.indexes).toEqual([
        { name: "idx_order_items_order_id", sql: "CREATE INDEX idx_order_items_order_id ON order_items(order_id)" },
      ]);
    });

    it("rejects an unknown table", async () => {
      const err = await rejectionOf(executeTool(db, "describe_table", { table: "shipments" }));
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("Unknown table: shipments");
    });

    it("rejects SQLite meta tables as unknown", async () => {
      const err = await rejectionOf(executeTool(db, "describe_table", { table: "sqlite_master" }));
      expect((err as Error).message).toBe("Unknown table: sqlite_master");
    });

    it.each(["orders; DROP TABLE orders", 'orders" OR 1=1', "orders o", "1orders", "orders--", "or ders"])(
      "rejects the unsafe table name %j without running any SQL",
      async (table) => {
        const err = await rejectionOf(executeTool(db, "describe_table", { table }));
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(`Invalid table name: ${table}`);
        expect((err as Error).message).not.toMatch(/syntax error/);
        // The table is still intact and unchanged.
        expect(listTables(db)).toEqual(["customers", "order_items", "orders"]);
        expect(db.prepare("SELECT COUNT(*) AS n FROM orders").get()).toEqual({ n: ORDER_COUNT });
      }
    );
  });

  describe("get_query_plan", () => {
    it("returns the real plan lines for the slow query before any new index exists", async () => {
      const outcome = await executeTool(db, "get_query_plan", { sql: SLOW_QUERY_FIXTURE });
      const { plan } = outcome.result as PlanResult;
      expect(outcome.mutated).toBe(false);
      expect(Array.isArray(plan)).toBe(true);
      expect(plan.length).toBeGreaterThan(0);
      expect(plan.every((line) => typeof line === "string" && line.length > 0)).toBe(true);
      const text = plan.join("\n");
      expect(text).toContain("idx_orders_customer_id");
      expect(text).not.toContain("idx_orders_status_created");
      expect(plan.length).toBe(queryPlan(db, SLOW_QUERY_FIXTURE).length);
      expect(plan).toEqual(queryPlan(db, SLOW_QUERY_FIXTURE).map((row) => row.detail));
    });

    it("accepts the same statement with and without a trailing semicolon", async () => {
      const withoutSemicolon = SLOW_QUERY_FIXTURE.trim().replace(/;+\s*$/, "");
      const withSemicolon = await executeTool(db, "get_query_plan", { sql: SLOW_QUERY_FIXTURE });
      const without = await executeTool(db, "get_query_plan", { sql: withoutSemicolon });
      expect((withSemicolon.result as PlanResult).plan).toEqual((without.result as PlanResult).plan);
    });

    it("accepts WITH queries", async () => {
      const outcome = await executeTool(db, "get_query_plan", {
        sql: "WITH paid AS (SELECT * FROM orders WHERE status = 'paid') SELECT COUNT(*) AS n FROM paid",
      });
      const { plan } = outcome.result as PlanResult;
      expect(plan.length).toBeGreaterThan(0);
    });

    it("maps raw plan rows to plain string details", () => {
      const rows = queryPlan(db, COUNT_QUERY);
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(typeof row.id).toBe("number");
        expect(typeof row.parent).toBe("number");
        expect(typeof row.detail).toBe("string");
      }
    });

    it.each([
      ["DELETE", "DELETE FROM orders"],
      ["UPDATE", "UPDATE orders SET status = 'paid'"],
      ["INSERT", "INSERT INTO orders(id, status) VALUES (999999, 'paid')"],
      ["DROP TABLE", "DROP TABLE orders"],
      ["PRAGMA", "PRAGMA table_info(orders)"],
      ["CREATE INDEX", "CREATE INDEX idx_injected ON orders(status)"],
      ["a stacked SELECT", "SELECT 1; DROP TABLE orders"],
      ["a stacked CTE", "WITH x AS (SELECT 1) SELECT * FROM x; DELETE FROM orders"],
    ])("rejects %s as not read-only", async (_label, sql) => {
      await expect(executeTool(db, "get_query_plan", { sql })).rejects.toThrow(
        "get_query_plan only accepts a single read-only SELECT statement."
      );
    });

    it("leaves the database untouched after rejected plans", async () => {
      const attempt = await rejectionOf(executeTool(db, "get_query_plan", { sql: "SELECT 1; DROP TABLE orders" }));
      expect(attempt).toBeInstanceOf(Error);
      expect(listTables(db)).toEqual(["customers", "order_items", "orders"]);
      expect(db.prepare("SELECT COUNT(*) AS n FROM orders").get()).toEqual({ n: ORDER_COUNT });
    });

    it("propagates SQLite errors for a malformed or unknown-table SELECT", async () => {
      await expect(executeTool(db, "get_query_plan", { sql: "SELECT * FROM no_such_table" })).rejects.toThrow(
        /no such table: no_such_table/
      );
      await expect(executeTool(db, "get_query_plan", { sql: "SELECT * FROM" })).rejects.toThrow(
        /incomplete input|syntax error/i
      );
    });
  });

  describe("benchmark_query", () => {
    it("runs five times by default and returns timing statistics plus the full result sample", async () => {
      const outcome = await executeTool(db, "benchmark_query", { sql: SLOW_QUERY_FIXTURE });
      const res = outcome.result as BenchmarkResult;
      expect(outcome.mutated).toBe(false);
      expect(res.runs).toBe(5);
      expect(res.rowsReturned).toBe(1);
      expect(res.sample).toEqual([EXPECTED_SLOW_ROW]);
      expect(Number.isFinite(res.medianMs)).toBe(true);
      expect(Number.isFinite(res.minMs)).toBe(true);
      expect(Number.isFinite(res.maxMs)).toBe(true);
      expect(res.minMs).toBeGreaterThanOrEqual(0);
      expect(res.minMs).toBeLessThanOrEqual(res.medianMs);
      expect(res.medianMs).toBeLessThanOrEqual(res.maxMs);
    });

    it("honors an explicit runs value", async () => {
      const outcome = await executeTool(db, "benchmark_query", { sql: SLOW_QUERY_FIXTURE, runs: 3 });
      const res = outcome.result as BenchmarkResult;
      expect(res.runs).toBe(3);
      expect(res.minMs).toBeLessThanOrEqual(res.medianMs);
      expect(res.medianMs).toBeLessThanOrEqual(res.maxMs);
      expect(res.sample).toEqual([EXPECTED_SLOW_ROW]);
    });

    it.each([
      ["a missing runs argument", { sql: COUNT_QUERY }, 5],
      ["a string runs argument", { sql: COUNT_QUERY, runs: "3" }, 5],
      ["a null runs argument", { sql: COUNT_QUERY, runs: null }, 5],
    ])("falls back to five runs for %s", async (_label, args, expectedRuns) => {
      const res = (await executeTool(db, "benchmark_query", args)).result as BenchmarkResult;
      expect(res.runs).toBe(expectedRuns);
      expect(res.rowsReturned).toBe(1);
      expect(res.sample).toEqual([{ n: ORDER_COUNT }]);
    });

    it("caps sample rows at three while reporting the full rowsReturned count", async () => {
      const sql = "SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status";
      const allRows = runSelect(db, sql);
      expect(allRows.length).toBe(4);
      const outcome = await executeTool(db, "benchmark_query", { sql, runs: 2 });
      const res = outcome.result as BenchmarkResult;
      expect(res.runs).toBe(2);
      expect(res.rowsReturned).toBe(4);
      expect(res.sample).toHaveLength(3);
      expect(res.sample).toEqual(allRows.slice(0, 3));
    });

    it("returns an empty sample and zero rows for a query that matches nothing", async () => {
      const res = (await executeTool(db, "benchmark_query", { sql: "SELECT * FROM orders WHERE 1 = 0", runs: 2 }))
        .result as BenchmarkResult;
      expect(res.runs).toBe(2);
      expect(res.rowsReturned).toBe(0);
      expect(res.sample).toEqual([]);
      expect(res.minMs).toBeLessThanOrEqual(res.medianMs);
      expect(res.medianMs).toBeLessThanOrEqual(res.maxMs);
    });

    it.each([
      ["DELETE", "DELETE FROM orders"],
      ["UPDATE", "UPDATE orders SET status = 'paid'"],
      ["INSERT", "INSERT INTO orders(id, customer_id, status, total_cents, created_at, updated_at) VALUES (999999, 1, 'paid', 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00')"],
      ["DROP TABLE", "DROP TABLE orders"],
      ["PRAGMA", "PRAGMA table_info(orders)"],
      ["CREATE INDEX", "CREATE INDEX idx_injected ON orders(status)"],
      ["VACUUM", "VACUUM"],
      ["a stacked SELECT", "SELECT 1; DROP TABLE orders"],
      ["a CTE followed by a statement", "WITH x AS (SELECT 1) SELECT * FROM x; DELETE FROM orders"],
    ])("rejects %s as not read-only and leaves the data untouched", async (_label, sql) => {
      await expect(executeTool(db, "benchmark_query", { sql })).rejects.toThrow(
        "benchmark_query only accepts a read-only SELECT statement."
      );
      expect(db.prepare("SELECT COUNT(*) AS n FROM orders").get()).toEqual({ n: ORDER_COUNT });
      expect(listTables(db)).toEqual(["customers", "order_items", "orders"]);
      expect(describeTable(db, "orders").indexes.map((i) => i.name)).toEqual(["idx_orders_customer_id"]);
    });

    it("propagates SQLite errors for invalid SELECT statements", async () => {
      await expect(executeTool(db, "benchmark_query", { sql: "SELECT * FROM no_such_table" })).rejects.toThrow(
        /no such table: no_such_table/
      );
      await expect(executeTool(db, "benchmark_query", { sql: "SELECT * FROM" })).rejects.toThrow(
        /incomplete input|syntax error/i
      );
    });
  });

  describe("benchmarkQuery (direct)", () => {
    it("counts the requested runs and keeps min <= median <= max over a 6,000-row table", () => {
      const res = benchmarkQuery(db, COUNT_QUERY, 7);
      expect(res.runs).toBe(7);
      expect(res.rowsReturned).toBe(1);
      expect(res.sample).toEqual([{ n: ORDER_COUNT }]);
      expect(res.minMs).toBeGreaterThanOrEqual(0);
      expect(res.minMs).toBeLessThanOrEqual(res.medianMs);
      expect(res.medianMs).toBeLessThanOrEqual(res.maxMs);
      expect(Number.isFinite(res.maxMs)).toBe(true);
    });

    it("computes the median as the middle element of the sorted timings", () => {
      // With an even run count the implementation picks sorted[floor(n / 2)]; either way
      // the reported median must sit between the reported min and max.
      for (const runs of [1, 2, 4, 9]) {
        const res = benchmarkQuery(db, COUNT_QUERY, runs);
        expect(res.runs).toBe(runs);
        expect(res.minMs).toBeLessThanOrEqual(res.medianMs);
        expect(res.medianMs).toBeLessThanOrEqual(res.maxMs);
      }
    });

    it.each([
      ["zero", 0, 1],
      ["a negative number", -5, 1],
      ["one", 1, 1],
      ["twenty-five", 25, 25],
      ["more than the cap", 100, 25],
      ["a huge number", 1_000_000, 25],
    ])("clamps runs=%s to %i run(s)", (_label, requested, expected) => {
      const res = benchmarkQuery(db, COUNT_QUERY, requested);
      expect(res.runs).toBe(expected);
      expect(res.rowsReturned).toBe(1);
      expect(res.minMs).toBeLessThanOrEqual(res.medianMs);
      expect(res.medianMs).toBeLessThanOrEqual(res.maxMs);
    });

    it("defaults to five runs when runs is omitted", () => {
      const res = benchmarkQuery(db, COUNT_QUERY);
      expect(res.runs).toBe(5);
      expect(res.sample).toEqual([{ n: ORDER_COUNT }]);
    });

    it("returns at most three sample rows from a deterministic multi-row result", () => {
      const sql = "SELECT id, status FROM orders WHERE status = 'paid' ORDER BY id";
      const allRows = runSelect(db, sql);
      const res = benchmarkQuery(db, sql, 2);
      expect(allRows.length).toBeGreaterThan(3);
      expect(res.rowsReturned).toBe(allRows.length);
      expect(res.sample).toHaveLength(3);
      expect(res.sample).toEqual(allRows.slice(0, 3));
    });

    it("rejects non-read-only SQL", () => {
      expect(() => benchmarkQuery(db, "DELETE FROM orders", 1)).toThrow(
        "benchmark_query only accepts a read-only SELECT statement."
      );
      expect(() => benchmarkQuery(db, "SELECT 1; DROP TABLE orders", 1)).toThrow(
        "benchmark_query only accepts a read-only SELECT statement."
      );
    });
  });

  describe("missing and invalid arguments", () => {
    const cases: { label: string; tool: string; args: unknown; key: string }[] = [
      { label: "describe_table with {}", tool: "describe_table", args: {}, key: "table" },
      { label: "describe_table with an empty table", tool: "describe_table", args: { table: "" }, key: "table" },
      { label: "describe_table with a whitespace table", tool: "describe_table", args: { table: "   " }, key: "table" },
      { label: "describe_table with a numeric table", tool: "describe_table", args: { table: 42 }, key: "table" },
      { label: "describe_table with a null table", tool: "describe_table", args: { table: null }, key: "table" },
      { label: "describe_table with an array table", tool: "describe_table", args: { table: ["orders"] }, key: "table" },
      { label: "describe_table with rawArgs as an array", tool: "describe_table", args: ["orders"], key: "table" },
      { label: "describe_table with rawArgs null", tool: "describe_table", args: null, key: "table" },
      { label: "get_query_plan with {}", tool: "get_query_plan", args: {}, key: "sql" },
      { label: "get_query_plan with an empty sql", tool: "get_query_plan", args: { sql: "" }, key: "sql" },
      { label: "get_query_plan with a whitespace sql", tool: "get_query_plan", args: { sql: "  \n\t " }, key: "sql" },
      { label: "get_query_plan with a numeric sql", tool: "get_query_plan", args: { sql: 123 }, key: "sql" },
      { label: "get_query_plan with rawArgs null", tool: "get_query_plan", args: null, key: "sql" },
      { label: "benchmark_query with {}", tool: "benchmark_query", args: {}, key: "sql" },
      { label: "benchmark_query with only runs", tool: "benchmark_query", args: { runs: 3 }, key: "sql" },
      { label: "benchmark_query with a null sql", tool: "benchmark_query", args: { sql: null, runs: 3 }, key: "sql" },
      { label: "benchmark_query with an array sql", tool: "benchmark_query", args: { sql: ["SELECT 1"] }, key: "sql" },
      { label: "create_index with {}", tool: "create_index", args: {}, key: "sql" },
      { label: "create_index with a whitespace sql", tool: "create_index", args: { sql: "   " }, key: "sql" },
      {
        label: "create_index with an array sql",
        tool: "create_index",
        args: { sql: ["CREATE INDEX x ON orders(status)"] },
        key: "sql",
      },
      {
        label: "create_index with rawArgs as a string",
        tool: "create_index",
        args: "CREATE INDEX x ON orders(status)",
        key: "sql",
      },
    ];

    it.each(cases)("$label is rejected as a ToolError", async ({ tool, args, key }) => {
      const err = await rejectionOf(executeTool(db, tool, args));
      expect(err).toBeInstanceOf(ToolError);
      expect((err as Error).message).toBe(`Missing required string argument "${key}".`);
      // Nothing was created or changed by the rejected call.
      expect(listTables(db)).toEqual(["customers", "order_items", "orders"]);
    });
  });

  describe("unknown tools", () => {
    it("lists every available tool in the error message", async () => {
      const err = await rejectionOf(executeTool(db, "drop_database", {}));
      expect(err).toBeInstanceOf(ToolError);
      expect((err as Error).message).toBe(
        'Unknown tool "drop_database". Available tools: list_tables, describe_table, get_query_plan, benchmark_query, create_index.'
      );
      for (const name of TOOL_NAMES) {
        expect((err as Error).message).toContain(name);
      }
    });

    it.each(["List_Tables", "LIST_TABLES", "list tables", "list-tables", ""])(
      "treats %j as an unknown tool name",
      async (name) => {
        const err = await rejectionOf(executeTool(db, name, {}));
        expect(err).toBeInstanceOf(ToolError);
        expect((err as Error).message).toContain(`Unknown tool "${name}". Available tools: `);
      }
    );

    it("still throws ToolError for an unknown tool with non-object args", async () => {
      const err = await rejectionOf(executeTool(db, "no_such_tool", null));
      expect(err).toBeInstanceOf(ToolError);
      expect((err as Error).message).toContain('Unknown tool "no_such_tool".');
    });
  });

  describe("create_index", () => {
    it("creates the index, reports its name/table/duration, and makes the planner use it", async () => {
      await withFreshDb(async (freshDb) => {
        const before = benchmarkQuery(freshDb, SLOW_QUERY_FIXTURE, 5);
        expect(before.rowsReturned).toBe(1);
        expect(before.sample).toEqual([EXPECTED_SLOW_ROW]);
        const planBefore = queryPlan(freshDb, SLOW_QUERY_FIXTURE).map((row) => row.detail);
        expect(planBefore.join("\n")).not.toContain("idx_orders_status_created");

        const sql = "CREATE INDEX idx_orders_status_created ON orders(status, created_at);";
        const outcome = await executeTool(freshDb, "create_index", { sql });

        expect(outcome.name).toBe("create_index");
        expect(outcome.args).toEqual({ sql });
        expect(outcome.mutated).toBe(true);
        expect(outcome.durationMs).toBeGreaterThanOrEqual(0);
        const created = outcome.result as CreateIndexResult;
        expect(created.name).toBe("idx_orders_status_created");
        expect(created.table).toBe("orders");
        expect(typeof created.durationMs).toBe("number");
        expect(created.durationMs).toBeGreaterThanOrEqual(0);

        // The index is real: it exists in sqlite_master and describe_table reports it.
        const stored = freshDb
          .prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?")
          .get("idx_orders_status_created");
        expect(stored).toEqual({ name: "idx_orders_status_created", tbl_name: "orders" });
        const info = describeTable(freshDb, "orders");
        expect(info.indexes.map((index) => index.name)).toEqual([
          "idx_orders_customer_id",
          "idx_orders_status_created",
        ]);

        // The planner now picks the new index for the exact slow query.
        const planAfter = queryPlan(freshDb, SLOW_QUERY_FIXTURE).map((row) => row.detail);
        expect(planAfter.some((detail) => detail.includes("idx_orders_status_created"))).toBe(true);
        const toolPlan = await executeTool(freshDb, "get_query_plan", { sql: SLOW_QUERY_FIXTURE });
        expect((toolPlan.result as PlanResult).plan.join("\n")).toContain("idx_orders_status_created");

        // The after benchmark returns the same answer as the before benchmark.
        // Wall-clock improvement is not asserted because sub-millisecond timings are
        // noisy; planner use of the new index above is the deterministic proof.
        const after = await executeTool(freshDb, "benchmark_query", { sql: SLOW_QUERY_FIXTURE, runs: 5 });
        const afterResult = after.result as BenchmarkResult;
        expect(afterResult.rowsReturned).toBe(before.rowsReturned);
        expect(afterResult.sample).toEqual(before.sample);
        expect(afterResult.sample).toEqual([EXPECTED_SLOW_ROW]);
        expect(afterResult.minMs).toBeLessThanOrEqual(afterResult.medianMs);
        expect(afterResult.medianMs).toBeLessThanOrEqual(afterResult.maxMs);
      });
    });

    it("accepts quoted identifiers and reports the unquoted name and table", async () => {
      await withFreshDb(async (freshDb) => {
        const sql = 'CREATE UNIQUE INDEX IF NOT EXISTS "idx_quoted_status" ON "orders" ("status", "created_at");';
        expect(validateIndexSql(sql)).toEqual({ ok: true, name: "idx_quoted_status", table: "orders" });
        const outcome = await executeTool(freshDb, "create_index", { sql });
        expect(outcome.mutated).toBe(true);
        const created = outcome.result as CreateIndexResult;
        expect(created.name).toBe("idx_quoted_status");
        expect(created.table).toBe("orders");
        expect(describeTable(freshDb, "orders").indexes.map((index) => index.name)).toContain("idx_quoted_status");
      });
    });

    it("allows a second identical statement only when IF NOT EXISTS is present", async () => {
      await withFreshDb(async (freshDb) => {
        const sql = "CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status)";
        const first = await executeTool(freshDb, "create_index", { sql });
        const second = await executeTool(freshDb, "create_index", { sql });
        expect((first.result as CreateIndexResult).name).toBe("idx_orders_status");
        expect((second.result as CreateIndexResult).name).toBe("idx_orders_status");
        expect(second.mutated).toBe(true);
        const matches = freshDb
          .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_orders_status'")
          .get();
        expect(matches).toEqual({ n: 1 });
        expect(describeTable(freshDb, "orders").indexes.map((index) => index.name)).toEqual([
          "idx_orders_customer_id",
          "idx_orders_status",
        ]);
      });
    });

    it("rejects a duplicate identical CREATE INDEX with the SQLite error and stays usable", async () => {
      await withFreshDb(async (freshDb) => {
        const sql = "CREATE INDEX idx_dup_status ON orders(status)";
        const first = await executeTool(freshDb, "create_index", { sql });
        expect((first.result as CreateIndexResult).name).toBe("idx_dup_status");

        // applyIndex (not the validator) rejects the duplicate, so this surfaces as a
        // plain Error prefixed with "SQLite rejected the index:" rather than a ToolError.
        const err = await rejectionOf(executeTool(freshDb, "create_index", { sql }));
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/^SQLite rejected the index: /);
        expect((err as Error).message).toMatch(/index idx_dup_status already exists/);

        // The failed call did not break the connection, the schema, or the data.
        expect(freshDb.prepare("SELECT COUNT(*) AS n FROM orders").get()).toEqual({ n: ORDER_COUNT });
        expect(listTables(freshDb)).toEqual(["customers", "order_items", "orders"]);
        expect(describeTable(freshDb, "orders").indexes.map((index) => index.name)).toEqual([
          "idx_dup_status",
          "idx_orders_customer_id",
        ]);
        const plan = queryPlan(freshDb, "SELECT * FROM orders WHERE status = 'paid'").map((row) => row.detail);
        expect(plan.join("\n")).toContain("idx_dup_status");
      });
    });

    it("rejects a UNIQUE index over duplicate data and leaves the schema unchanged", async () => {
      await withFreshDb(async (freshDb) => {
        const err = await rejectionOf(
          executeTool(freshDb, "create_index", { sql: "CREATE UNIQUE INDEX idx_customers_region_unique ON customers(region)" })
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/^SQLite rejected the index: /);
        expect((err as Error).message).toMatch(/UNIQUE constraint failed: customers\.region/);
        expect(describeTable(freshDb, "customers").indexes).toEqual([]);
        expect(freshDb.prepare("SELECT COUNT(*) AS n FROM customers").get()).toEqual({ n: CUSTOMER_COUNT });
      });
    });

    const rejectedSql: { label: string; sql: string; error: string }[] = [
      { label: "CREATE TABLE", sql: "CREATE TABLE hacked (id INTEGER PRIMARY KEY)", error: NOT_INDEX_ERROR },
      { label: "DROP INDEX", sql: "DROP INDEX idx_orders_customer_id", error: NOT_INDEX_ERROR },
      { label: "DELETE", sql: "DELETE FROM orders", error: NOT_INDEX_ERROR },
      { label: "a stacked DROP TABLE", sql: "CREATE INDEX idx_x ON orders(status); DROP TABLE orders", error: SINGLE_STATEMENT_ERROR },
      {
        label: "stacked CREATE INDEX statements",
        sql: "CREATE INDEX idx_x ON orders(status); CREATE INDEX idx_y ON orders(status)",
        error: SINGLE_STATEMENT_ERROR,
      },
      {
        label: "a disallowed keyword in a literal",
        sql: "CREATE INDEX idx_x ON orders(status) WHERE note = 'vacuum'",
        error: DISALLOWED_KEYWORD_ERROR,
      },
      { label: "an empty statement", sql: "   ", error: 'Missing required string argument "sql".' },
    ];

    it.each(rejectedSql)("rejects $label as a ToolError before touching the database", async ({ sql, error }) => {
      await withFreshDb(async (freshDb) => {
        const err = await rejectionOf(executeTool(freshDb, "create_index", { sql }));
        expect(err).toBeInstanceOf(ToolError);
        expect((err as Error).message).toBe(error);
        expect(listTables(freshDb)).toEqual(["customers", "order_items", "orders"]);
        expect(describeTable(freshDb, "orders").indexes.map((index) => index.name)).toEqual(["idx_orders_customer_id"]);
        expect(freshDb.prepare("SELECT COUNT(*) AS n FROM orders").get()).toEqual({ n: ORDER_COUNT });
      });
    });
  });
});

describe("listIndexes", () => {
  it("names created indexes and leaves out automatic ones", () => {
    const mem: DatabaseSync = new DatabaseSyncImpl(":memory:");
    mem.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, code TEXT UNIQUE, qty INTEGER)");
    expect(listIndexes(mem)).toEqual([]);
    mem.exec("CREATE INDEX idx_t_qty ON t(qty)");
    expect(listIndexes(mem)).toEqual(["idx_t_qty"]);
    mem.close();
  });
});
