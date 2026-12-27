import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { DatabaseSync: DatabaseSyncImpl } = require("node:sqlite");
import { describe, expect, it } from "vitest";
import { benchmarkQuery, isReadOnlySql, validateIndexSql } from "../src/db/queries.js";

const NOT_INDEX_ERROR = "Only CREATE INDEX statements are allowed (no triggers, views, or table changes).";
const SINGLE_STATEMENT_ERROR = "Only a single statement is allowed.";
const DISALLOWED_KEYWORD_ERROR = "Statement contains a disallowed keyword.";

describe("validateIndexSql", () => {
  it("accepts a simple CREATE INDEX and returns the parsed name and table", () => {
    expect(validateIndexSql("CREATE INDEX idx_orders_status ON orders(status)")).toEqual({
      ok: true,
      name: "idx_orders_status",
      table: "orders",
    });
  });

  it("is case-insensitive and tolerates extra whitespace and newlines", () => {
    expect(validateIndexSql("create index idx_lower on orders(status)")).toEqual({
      ok: true,
      name: "idx_lower",
      table: "orders",
    });
    expect(validateIndexSql("  CREATE   INDEX\n  idx_spaced\n  ON\n  orders\n  ( status, created_at )  ")).toEqual({
      ok: true,
      name: "idx_spaced",
      table: "orders",
    });
    expect(validateIndexSql("CREATE INDEX idx_mixed ON orders ( status , created_at )")).toEqual({
      ok: true,
      name: "idx_mixed",
      table: "orders",
    });
  });

  it("accepts UNIQUE INDEX and reports the index name, not the UNIQUE keyword", () => {
    expect(validateIndexSql("CREATE UNIQUE INDEX idx_customers_email ON customers(email)")).toEqual({
      ok: true,
      name: "idx_customers_email",
      table: "customers",
    });
    expect(validateIndexSql("create unique index idx_lower_unique on customers(code)")).toEqual({
      ok: true,
      name: "idx_lower_unique",
      table: "customers",
    });
  });

  it("accepts IF NOT EXISTS, alone and combined with UNIQUE", () => {
    expect(validateIndexSql("CREATE INDEX IF NOT EXISTS idx_ine ON orders(status)")).toEqual({
      ok: true,
      name: "idx_ine",
      table: "orders",
    });
    expect(validateIndexSql("CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_ine ON customers(email)")).toEqual({
      ok: true,
      name: "idx_unique_ine",
      table: "customers",
    });
  });

  it("accepts double-quoted, backtick-quoted, and bracket-quoted identifiers", () => {
    expect(validateIndexSql('CREATE INDEX "idx_quoted" ON "orders"(status)')).toEqual({
      ok: true,
      name: "idx_quoted",
      table: "orders",
    });
    expect(validateIndexSql("CREATE INDEX `idx_backtick` ON `orders` (status)")).toEqual({
      ok: true,
      name: "idx_backtick",
      table: "orders",
    });
    expect(validateIndexSql("CREATE INDEX [idx_bracket] ON [orders] (status)")).toEqual({
      ok: true,
      name: "idx_bracket",
      table: "orders",
    });
    expect(validateIndexSql('CREATE INDEX IF NOT EXISTS "idx_quoted_ine" ON "order_items"("order_id")')).toEqual({
      ok: true,
      name: "idx_quoted_ine",
      table: "order_items",
    });
  });

  it("strips one or more trailing semicolons", () => {
    expect(validateIndexSql("CREATE INDEX idx_one_semi ON orders(status);")).toEqual({
      ok: true,
      name: "idx_one_semi",
      table: "orders",
    });
    expect(validateIndexSql("CREATE INDEX idx_many_semi ON orders(status);;;  ")).toEqual({
      ok: true,
      name: "idx_many_semi",
      table: "orders",
    });
  });

  it("accepts allowed keywords inside identifiers and string literals it does not flag", () => {
    expect(validateIndexSql("CREATE INDEX idx_orders_updated_at ON orders(updated_at, created_at)")).toEqual({
      ok: true,
      name: "idx_orders_updated_at",
      table: "orders",
    });
    expect(validateIndexSql("CREATE INDEX idx_paid_orders ON orders(created_at) WHERE status = 'paid'")).toEqual({
      ok: true,
      name: "idx_paid_orders",
      table: "orders",
    });
  });

  it.each([
    ["two CREATE INDEX statements", "CREATE INDEX idx_a ON orders(status); CREATE INDEX idx_b ON orders(status)"],
    ["an index followed by DROP TABLE", "CREATE INDEX idx_a ON orders(status); DROP TABLE orders"],
    ["an index followed by a write", "CREATE INDEX idx_a ON orders(status); DELETE FROM orders"],
    ["a comment-free stacked statement without whitespace", "CREATE INDEX idx_a ON orders(status);VACUUM"],
  ])("rejects multiple statements (%s)", (_label, sql) => {
    expect(validateIndexSql(sql)).toEqual({ ok: false, error: SINGLE_STATEMENT_ERROR });
  });

  it.each([
    ["DROP INDEX", "DROP INDEX idx_orders_customer_id"],
    ["DROP TABLE", "DROP TABLE orders"],
    ["DELETE", "DELETE FROM orders"],
    ["UPDATE", "UPDATE orders SET status = 'paid'"],
    ["INSERT", "INSERT INTO orders(id, status) VALUES (1, 'paid')"],
    ["REPLACE", "REPLACE INTO orders(id, status) VALUES (1, 'paid')"],
    ["ALTER TABLE", "ALTER TABLE orders ADD COLUMN note TEXT"],
    ["PRAGMA", "PRAGMA table_info(orders)"],
    ["ATTACH DATABASE", "ATTACH DATABASE ':memory:' AS other"],
    ["DETACH DATABASE", "DETACH DATABASE other"],
    ["VACUUM", "VACUUM"],
    ["ANALYZE", "ANALYZE"],
    ["a SELECT", "SELECT * FROM orders"],
  ])("rejects %s", (_label, sql) => {
    const result = validateIndexSql(sql);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(NOT_INDEX_ERROR);
  });

  it.each([
    ["CREATE TABLE", "CREATE TABLE hacked (id INTEGER PRIMARY KEY)"],
    ["CREATE VIEW", "CREATE VIEW v AS SELECT * FROM orders"],
    ["CREATE TRIGGER without a semicolon", "CREATE TRIGGER tr AFTER INSERT ON orders BEGIN SELECT 1 END"],
    ["CREATE TRIGGER with a semicolon in its body", "CREATE TRIGGER tr AFTER INSERT ON orders BEGIN SELECT 1; END"],
    ["CREATE VIRTUAL TABLE", "CREATE VIRTUAL TABLE docs USING fts5(body)"],
    ["CREATE TEMP INDEX", "CREATE TEMP INDEX idx_temp ON orders(status)"],
    ["CREATE INDEX IF NOT EXISTS in the wrong position", "CREATE INDEX idx_bad IF NOT EXISTS ON orders(status)"],
    ["CREATE without INDEX", "CREATE orders"],
  ])("rejects non-index CREATE statements (%s)", (_label, sql) => {
    const result = validateIndexSql(sql);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(NOT_INDEX_ERROR);
  });

  it.each([
    ["an empty string", ""],
    ["whitespace only", "   \n\t  "],
    ["only a semicolon", ";"],
    ["only trailing semicolons and whitespace", " ;;; "],
  ])("rejects %s", (_label, sql) => {
    const result = validateIndexSql(sql);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(NOT_INDEX_ERROR);
  });

  it.each([
    ["no ON clause", "CREATE INDEX idx_no_on"],
    ["ON without a column list", "CREATE INDEX idx_no_columns ON orders"],
    ["missing parens after the table", "CREATE INDEX idx_no_parens ON orders WHERE status = 'paid'"],
    ["ON missing before the table", "CREATE INDEX idx_missing_on orders(status)"],
    ["ON misspelled", "CREATE INDEX idx_typo ONN orders(status)"],
    ["ON inside the column list only", "CREATE INDEX idx_columns(first ON)"],
  ])("rejects an index statement with %s", (_label, sql) => {
    const result = validateIndexSql(sql);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(NOT_INDEX_ERROR);
  });

  it.each(["drop", "delete", "update", "insert", "alter", "attach", "pragma", "vacuum"])(
    "rejects a valid-looking index statement containing the keyword %s",
    (keyword) => {
      const result = validateIndexSql(
        `CREATE INDEX idx_${keyword} ON orders(status) WHERE note = '${keyword}'`
      );
      expect(result).toEqual({ ok: false, error: DISALLOWED_KEYWORD_ERROR });
    }
  );

  it("matches disallowed keywords case-insensitively and only on whole words", () => {
    expect(validateIndexSql("CREATE INDEX idx_kw ON orders(status) WHERE note = 'DROP'")).toEqual({
      ok: false,
      error: DISALLOWED_KEYWORD_ERROR,
    });
    // "updates" and "dropped" are not the keywords "update" and "drop".
    expect(validateIndexSql("CREATE INDEX idx_updates ON orders(updated_at) WHERE note = 'updates dropped'")).toEqual({
      ok: true,
      name: "idx_updates",
      table: "orders",
    });
  });
});

describe("isReadOnlySql", () => {
  it.each([
    ["a simple SELECT", "SELECT 1"],
    ["a lowercase SELECT", "select * from orders"],
    ["a leading-whitespace SELECT", "  \n\t SELECT COUNT(*) FROM orders"],
    ["a SELECT with a trailing semicolon", "SELECT 1;"],
    ["a SELECT with whitespace after the semicolon", "SELECT 1 ;  "],
    ["a SELECT with several trailing semicolons", "SELECT 1;;;"],
    ["a multiline SELECT", "SELECT *\nFROM orders\nWHERE status = 'paid';"],
    ["a CTE starting with WITH", "WITH paid AS (SELECT * FROM orders WHERE status = 'paid') SELECT COUNT(*) FROM paid"],
    ["a lowercase CTE", "with x as (select 1) select * from x"],
    ["EXPLAIN", "EXPLAIN SELECT * FROM orders"],
    ["EXPLAIN QUERY PLAN", "EXPLAIN QUERY PLAN SELECT * FROM orders"],
    ["a lowercase EXPLAIN QUERY PLAN", "explain query plan select * from orders;"],
  ])("accepts %s", (_label, sql) => {
    expect(isReadOnlySql(sql)).toBe(true);
  });

  it("rejects SELECT followed by a second statement", () => {
    expect(isReadOnlySql("SELECT 1; DROP TABLE orders")).toBe(false);
    expect(isReadOnlySql("SELECT 1; SELECT 2")).toBe(false);
    expect(isReadOnlySql("SELECT 1;DELETE FROM orders")).toBe(false);
    expect(isReadOnlySql("SELECT * FROM orders; PRAGMA writable_schema = ON")).toBe(false);
  });

  it("rejects a CTE followed by a second statement", () => {
    expect(isReadOnlySql("WITH x AS (SELECT 1) SELECT * FROM x; SELECT 2")).toBe(false);
    expect(isReadOnlySql("WITH x AS (SELECT 1) SELECT * FROM x; DROP TABLE orders")).toBe(false);
  });

  it.each([
    ["INSERT", "INSERT INTO orders(id, status) VALUES (1, 'paid')"],
    ["UPDATE", "UPDATE orders SET status = 'paid'"],
    ["DELETE", "DELETE FROM orders"],
    ["REPLACE", "REPLACE INTO orders(id, status) VALUES (1, 'paid')"],
    ["DROP TABLE", "DROP TABLE orders"],
    ["DROP INDEX", "DROP INDEX idx_orders_customer_id"],
    ["CREATE TABLE", "CREATE TABLE t (id INTEGER)"],
    ["CREATE INDEX", "CREATE INDEX idx_x ON orders(status)"],
    ["ALTER TABLE", "ALTER TABLE orders ADD COLUMN note TEXT"],
    ["PRAGMA", "PRAGMA table_info(orders)"],
    ["ATTACH", "ATTACH DATABASE ':memory:' AS other"],
    ["VACUUM", "VACUUM"],
    ["BEGIN", "BEGIN"],
    ["COMMIT", "COMMIT"],
  ])("rejects the write statement %s", (_label, sql) => {
    expect(isReadOnlySql(sql)).toBe(false);
  });

  it.each([
    ["an empty string", ""],
    ["whitespace only", "   \n\t "],
    ["a lone semicolon", ";"],
    ["a leading semicolon before SELECT", "; SELECT 1"],
    ["a semicolon between a keyword and SELECT", "SELECT 1 ; DROP TABLE orders"],
  ])("rejects %s", (_label, sql) => {
    expect(isReadOnlySql(sql)).toBe(false);
  });

  it("requires a whole leading keyword, not just a matching prefix", () => {
    expect(isReadOnlySql("SELECTED 1")).toBe(false);
    expect(isReadOnlySql("selection FROM orders")).toBe(false);
    expect(isReadOnlySql("WITHOUT ROWID")).toBe(false);
    expect(isReadOnlySql("EXPLAINER SELECT 1")).toBe(false);
    expect(isReadOnlySql("DELETE FROM orders RETURNING *")).toBe(false);
  });
});

describe("read-only guard looks past the first keyword", () => {
  it("isReadOnlySql rejects WITH-prefixed DELETE/UPDATE/INSERT and EXPLAIN of a write", () => {
    expect(isReadOnlySql("WITH x AS (SELECT 1) DELETE FROM orders")).toBe(false);
    expect(isReadOnlySql("WITH x AS (SELECT 1) UPDATE orders SET status = 'paid'")).toBe(false);
    expect(isReadOnlySql("WITH x AS (SELECT 1) INSERT INTO orders(id, status) VALUES (1, 'paid')")).toBe(false);
    expect(isReadOnlySql("EXPLAIN DELETE FROM orders")).toBe(false);
  });

  it("still accepts reads that only mention write keywords inside quotes or as a function", () => {
    expect(isReadOnlySql("SELECT * FROM audit WHERE action = 'delete'")).toBe(true);
    expect(isReadOnlySql("SELECT replace(status, 'a', 'b'), created_at, \"update\" FROM orders")).toBe(true);
  });

  it("benchmarkQuery refuses WITH ... DELETE instead of deleting every row", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "indexwitness-guard-"));
    const db = new DatabaseSyncImpl(path.join(dir, "guard.db"));
    try {
      db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT); INSERT INTO orders (status) VALUES ('paid'), ('paid'), ('new');");
      expect(() => benchmarkQuery(db, "WITH x AS (SELECT 1) DELETE FROM orders", 1)).toThrow(/read-only/i);
      const row = db.prepare("SELECT COUNT(*) AS n FROM orders").get() as { n: number };
      expect(row.n).toBe(3);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
