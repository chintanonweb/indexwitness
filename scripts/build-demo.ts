/**
 * Builds the static replay in _site/: public/, data/runs.json and docs/demo.mp4 (if it exists).
 * Uses only Node built-ins, so `node scripts/build-demo.ts` works on Node 24 without npm install.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = path.join(root, "_site");
const runsFile = path.join(root, "data", "runs.json");
const video = path.join(root, "docs", "demo.mp4");

function fail(message: string): never {
  console.error(`build-demo: ${message}`);
  process.exit(1);
}

if (!existsSync(runsFile)) fail("data/runs.json is missing. Record a run and commit the file first.");
const text = readFileSync(runsFile, "utf8");
let runs: unknown;
try {
  runs = (JSON.parse(text) as { runs?: unknown } | null)?.runs;
} catch {
  fail("data/runs.json is not valid JSON.");
}
if (!Array.isArray(runs) || runs.length === 0) fail("data/runs.json has no runs to replay.");

rmSync(site, { recursive: true, force: true });
mkdirSync(site);
cpSync(path.join(root, "public"), site, { recursive: true, filter: (file) => path.basename(file) !== ".DS_Store" });
writeFileSync(path.join(site, "runs.json"), text);
const hasVideo = existsSync(video);
if (hasVideo) cpSync(video, path.join(site, "demo.mp4"));

console.log(`Built _site/ with ${runs.length} recorded runs${hasVideo ? " and demo.mp4" : ""}.`);
