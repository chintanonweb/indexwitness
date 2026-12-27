import "dotenv/config";
import { runAgent } from "../src/agent/runner.js";
import { isQueryId } from "../src/db/workload.js";
import { isAgentMode } from "../src/agent/types.js";

function arg(name: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (inline) return inline.split("=").slice(1).join("=");
  return fallback;
}

const mode = arg("mode", "guarded");
if (!isAgentMode(mode)) {
  console.error('Usage: tsx scripts/run-agent.ts --mode naive|feedback|trimmed|pinned|gated|guarded [--query revenue|product]');
  process.exit(1);
}

const queryId = arg("query", "revenue");
if (!isQueryId(queryId)) {
  console.error('--query must be "revenue" or "product"');
  process.exit(1);
}

const result = await runAgent({
  mode,
  queryId,
  onEvent: (event) => {
    if (event.type === "step" && event.step) {
      const s = event.step;
      const meta =
        s.kind === "model"
          ? `tokens ${s.tokensIn}in/${s.tokensOut}out  cost $${s.costUsd?.toFixed(5)}  ${s.durationMs}ms`
          : s.kind === "tool"
            ? `${s.ok ? "ok" : "ERROR"}  ${s.durationMs}ms`
            : s.kind;
      console.log(`[${String(s.index).padStart(2)}] ${s.kind.padEnd(7)} ${s.name}  ${meta}`);
      if (s.thought) console.log(`     thought: ${s.thought.slice(0, 180)}`);
      if (s.error) console.log(`     error: ${s.error.slice(0, 240)}`);
      if (s.kind === "tool" && s.resultPreview) console.log(`     result: ${s.resultPreview.slice(0, 200)}`);
    }
  },
});

const { steps, ...summary } = result;
console.log("\n=== RUN SUMMARY ===");
console.log(JSON.stringify(summary, null, 2));
