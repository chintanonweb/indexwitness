import type { DatabaseSync } from "node:sqlite";
import {
  applyIndex,
  benchmarkQuery,
  describeTable,
  listTables,
  queryPlan,
  tableRowCount,
  validateIndexSql,
} from "../db/queries.js";

export interface ToolDefinition {
  name: string;
  description: string;
  params: string;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_tables",
    description: "List every table in the working database with its row count.",
    params: "{}",
  },
  {
    name: "describe_table",
    description: "Show columns and existing indexes for one table.",
    params: '{"table": string}',
  },
  {
    name: "get_query_plan",
    description: "Run EXPLAIN QUERY PLAN for one read-only SELECT statement on the working database.",
    params: '{"sql": string}',
  },
  {
    name: "benchmark_query",
    description: "Execute one read-only SELECT statement repeatedly on the working database and return median/min/max latency in ms, row count, and a sample row.",
    params: '{"sql": string, "runs"?: number}',
  },
  {
    name: "create_index",
    description: "Create one index on the working database. Only a single CREATE INDEX statement is accepted.",
    params: '{"sql": string}',
  },
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);

export interface ToolOutcome {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
  durationMs: number;
  /** True when this tool call changed the working database (used to classify before/after benchmarks). */
  mutated?: boolean;
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolError(`Missing required string argument "${key}".`);
  }
  return value;
}

export async function executeTool(db: DatabaseSync, name: string, rawArgs: unknown): Promise<ToolOutcome> {
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
  const t0 = performance.now();
  let mutated = false;
  let result: unknown;

  switch (name) {
    case "list_tables": {
      const tables = listTables(db).map((t) => ({ table: t, rows: tableRowCount(db, t) }));
      result = { tables };
      break;
    }
    case "describe_table": {
      const table = requireString(args, "table");
      result = describeTable(db, table);
      break;
    }
    case "get_query_plan": {
      const sql = requireString(args, "sql");
      const plan = queryPlan(db, sql).map((r) => r.detail);
      result = { plan };
      break;
    }
    case "benchmark_query": {
      const sql = requireString(args, "sql");
      const runs = typeof args.runs === "number" ? args.runs : 5;
      result = benchmarkQuery(db, sql, runs);
      break;
    }
    case "create_index": {
      const sql = requireString(args, "sql");
      const check = validateIndexSql(sql);
      if (!check.ok) throw new ToolError(check.error);
      result = applyIndex(db, sql);
      mutated = true;
      break;
    }
    default:
      throw new ToolError(`Unknown tool "${name}". Available tools: ${TOOL_NAMES.join(", ")}.`);
  }

  return {
    name,
    args,
    result,
    durationMs: Math.round((performance.now() - t0) * 100) / 100,
    mutated,
  };
}
