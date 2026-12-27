import type { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { DatabaseSync: DatabaseSyncImpl } = require("node:sqlite");
import { WORK_DB, dbSizeMb } from "./seed.js";

export interface TableInfo {
  name: string;
  rows: number;
  columns: { name: string; type: string; pk: boolean }[];
  indexes: { name: string; sql: string }[];
}

export interface PlanRow {
  id: number;
  parent: number;
  detail: string;
}

export interface BenchmarkResult {
  medianMs: number;
  minMs: number;
  maxMs: number;
  runs: number;
  rowsReturned: number;
  sample: unknown[];
}

const READ_ONLY_START = /^\s*(select|with|explain)\b/i;
const WRITE_KEYWORD = /\b(insert|update|delete|replace\s+into|drop|alter|create|attach|detach|pragma|vacuum|reindex)\b/i;
const QUOTED = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]/g;

export function isReadOnlySql(sql: string): boolean {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  if (trimmed.includes(";")) return false;
  // "WITH x AS (...) DELETE" also starts with an allowed keyword, so look for writes outside quotes.
  return READ_ONLY_START.test(trimmed) && !WRITE_KEYWORD.test(trimmed.replace(QUOTED, "''"));
}

export function validateIndexSql(sql: string): { ok: true; name: string; table: string } | { ok: false; error: string } {
  const trimmed = sql.trim().replace(/;+\s*$/, "");
  const m = trimmed.match(/^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s+ON\s+["`[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?\s*\(/i);
  if (!m) return { ok: false, error: "Only CREATE INDEX statements are allowed (no triggers, views, or table changes)." };
  if (trimmed.includes(";")) return { ok: false, error: "Only a single statement is allowed." };
  if (/\b(drop|delete|update|insert|alter|attach|pragma|vacuum)\b/i.test(trimmed)) {
    return { ok: false, error: "Statement contains a disallowed keyword." };
  }
  return { ok: true, name: m[1], table: m[2] };
}

export function openWorkDb(): DatabaseSync {
  const db = new DatabaseSyncImpl(WORK_DB);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

export function listTables(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return rows.map((r) => r.name);
}

/** Every named index in the database, so a query plan can be tied to the schema it was read from. */
export function listIndexes(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL ORDER BY name").all();
  return rows.map((row) => String(row.name));
}

export function tableRowCount(db: DatabaseSync, table: string): number {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error(`Invalid table name: ${table}`);
  const row = db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number };
  return row.n;
}

export function describeTable(db: DatabaseSync, table: string): TableInfo {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table)) throw new Error(`Invalid table name: ${table}`);
  const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
  if (!exists) throw new Error(`Unknown table: ${table}`);
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string; type: string; pk: number }[];
  const idx = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL ORDER BY name")
    .all(table) as { name: string; sql: string }[];
  return {
    name: table,
    rows: tableRowCount(db, table),
    columns: cols.map((c) => ({ name: c.name, type: c.type, pk: c.pk > 0 })),
    indexes: idx,
  };
}

export function queryPlan(db: DatabaseSync, sql: string): PlanRow[] {
  if (!isReadOnlySql(sql)) throw new Error("get_query_plan only accepts a single read-only SELECT statement.");
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as unknown as PlanRow[];
  return rows.map((r) => ({ id: Number(r.id), parent: Number(r.parent), detail: String(r.detail) }));
}

export function runSelect(db: DatabaseSync, sql: string): unknown[] {
  if (!isReadOnlySql(sql)) throw new Error("Only read-only SELECT statements are allowed.");
  return db.prepare(sql).all() as unknown[];
}

export function benchmarkQuery(db: DatabaseSync, sql: string, runs = 5): BenchmarkResult {
  if (!isReadOnlySql(sql)) throw new Error("benchmark_query only accepts a read-only SELECT statement.");
  const stmt = db.prepare(sql);
  // Warm one unpinned execution so the cache state is consistent between before/after runs.
  stmt.all();
  const times: number[] = [];
  let rows: unknown[] = [];
  for (let i = 0; i < Math.max(1, Math.min(runs, 25)); i++) {
    const t0 = performance.now();
    rows = stmt.all() as unknown[];
    times.push(performance.now() - t0);
  }
  const sorted = [...times].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return {
    medianMs: Math.round(median * 100) / 100,
    minMs: Math.round(sorted[0] * 100) / 100,
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
    runs: times.length,
    rowsReturned: rows.length,
    sample: rows.slice(0, 3),
  };
}

export function applyIndex(db: DatabaseSync, sql: string): { name: string; table: string; durationMs: number; dbSizeMb: number } {
  const check = validateIndexSql(sql);
  if (!check.ok) throw new Error(check.error);
  const t0 = performance.now();
  try {
    db.exec(sql.trim().replace(/;+\s*$/, ""));
  } catch (err) {
    throw new Error(`SQLite rejected the index: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    name: check.name,
    table: check.table,
    durationMs: Math.round((performance.now() - t0) * 100) / 100,
    dbSizeMb: dbSizeMb(),
  };
}
