import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentRunResult } from "./types.js";

const DATA_DIR = path.resolve(process.cwd(), "data");
const RUNS_FILE = path.join(DATA_DIR, "runs.json");

interface RunsFile {
  runs: AgentRunResult[];
}

export function loadRuns(): AgentRunResult[] {
  try {
    if (!existsSync(RUNS_FILE)) return [];
    const parsed = JSON.parse(readFileSync(RUNS_FILE, "utf8")) as RunsFile;
    return Array.isArray(parsed.runs) ? parsed.runs : [];
  } catch {
    return [];
  }
}

/** Keep the newest first; finished runs only, never the placeholder. */
export function saveRun(result: AgentRunResult): void {
  mkdirSync(DATA_DIR, { recursive: true });
  const runs = loadRuns().filter((r) => r.id !== result.id);
  runs.unshift(result);
  writeFileSync(RUNS_FILE, `${JSON.stringify({ runs: runs.slice(0, 100) }, null, 2)}\n`);
}
