# IndexWitness

**Find the query plan. Prove the fix.**

IndexWitness is a TypeScript agent that tunes slow SQLite queries. It inspects a real database, reads the query plan, benchmarks the query, creates an index and writes a report. Every run is traced with [Sentry Agent Tracing](https://docs.sentry.io/product/agents/).

It is also a small experiment. The repo ships six versions of the agent loop that differ in how much tool output reaches the model:

| Version | `--mode` | What reaches the model |
| --- | --- | --- |
| v1 | `naive` | No tool results. They are only logged. This is the deliberate baseline. |
| v1 + feedback | `feedback` | Every tool result, with the same prompt as v1. |
| Trimmed | `trimmed` | Only the latest 3 tool results, to save tokens. |
| Trimmed + pinned | `pinned` | As trimmed, plus the first query plan and the first benchmark. |
| Trimmed + gate | `gated` | As trimmed, but a final answer is rejected until every result has been in its input. |
| v2 | `guarded` | Every tool result, plus a stricter prompt, an evidence checklist, a loop guard and a tighter token budget. |

The step limit is 10 for the first four, 12 with the gate and 11 for v2. A normal run is nine tool calls and an answer.

Every version usually makes the query much faster. Answers written without the original query plan in the final prompt invent the reason.

**[Watch the narrated demo (92 s)](https://chintanonweb.github.io/indexwitness/demo.mp4)** ([transcript](docs/demo-transcript.md)) · **[Browse the recorded runs](https://chintanonweb.github.io/indexwitness/)**

![Dashboard with the six versions and a v1 run: 141.48x faster, but the claimed scan of order_items is not in the real plan](docs/screenshots/dashboard-six-versions.png)

## Results

69 runs on two queries, 38 of which finished with an answer:

| Tool results in the final model call | Answers | Invented a table scan |
| --- | --- | --- |
| None (v1) | 11 | **11** |
| Some, without the original query plan (4 trimmed, 1 gated) | 5 | **5** |
| Some, with the original query plan (pinned) | 4 | **0** |
| All of them | 18 | **0** |

By version:

| | v1 | v1 + feedback | Trimmed | Trimmed + pinned | Trimmed + gate | v2 |
| --- | --- | --- | --- | --- | --- | --- |
| Runs that finished with an answer | 11 of 12 | 5 of 6 | 4 of 18 | 4 of 12 | 5 of 12 | 9 of 9 |
| Answers that invented a table scan | 11 of 11 | 0 of 5 | 4 of 4 | 0 of 4 | 1 of 5 | 0 of 9 |
| Model calls that saw a tool result | 0 of 116 | 54 of 60 | 162 of 180 | 108 of 120 | 129 of 141 | 81 of 90 |
| Tokens per run (mean) | 15,356 | 23,180 | 19,533 | 19,766 | 25,483 | 26,338 |
| Tokens spent per finished answer | 16,752 | 27,816 | 87,900 | 59,297 | 61,159 | 26,338 |

In trimmed, pinned and full-feedback runs alike, 90% of model calls saw a tool result. What differs is what the final call had. The last row divides all tokens a version used, including runs that never answered, by its finished answers.

Median time, tokens, cost and speedup per run (range in parentheses), including runs that never answered:

| Query and version | Runs | Run time | Tokens | Cost | Speedup |
| --- | --- | --- | --- | --- | --- |
| Revenue, v1 | 8 | 68.5 s | 16,626 | $0.0791 | 3.58x (3.28 to 3.71) |
| Revenue, v1 + feedback | 3 | 82.6 s | 24,938 | $0.1202 | 4.79x (4.75 to 5.02) |
| Revenue, trimmed | 9 | 79.4 s | 20,744 | $0.1011 | 5.08x (3.58 to 5.28) |
| Revenue, trimmed + pinned | 6 | 77.8 s | 21,202 | $0.1039 | 4.13x (3.54 to 5.42) |
| Revenue, trimmed + gate | 6 | 101.7 s | 27,573 | $0.1396 | 4.12x (3.19 to 5.79) |
| Revenue, v2 | 6 | 67.9 s | 26,834 | $0.1180 | 3.79x (3.31 to 5.33) |
| Product, v1 | 4 | 64.0 s | 13,291 | $0.0613 | 139.13x (135.94 to 156.83) |
| Product, v1 + feedback | 3 | 70.3 s | 21,400 | $0.0960 | 86.74x (71.80 to 147.51) |
| Product, trimmed | 9 | 74.9 s | 18,028 | $0.0852 | 98.23x (1.15 to 160.70) |
| Product, trimmed + pinned | 6 | 74.4 s | 18,205 | $0.0853 | 150.64x (65.82 to 165.33) |
| Product, trimmed + gate | 6 | 91.6 s | 23,332 | $0.1106 | 89.10x (72.06 to 153.62) |
| Product, v2 | 3 | 67.4 s | 24,358 | $0.1076 | 95.86x (95.13 to 147.28) |

`npm run summary` prints the medians and per-run details from [`data/runs.json`](data/runs.json).

"Revenue" is paid EU revenue over three months. "Product" is units sold for one product, added after v1 and v2 were built, to test the finding on a second query.

## How it works

```mermaid
flowchart LR
  T[Slow query] --> M[Model call]
  M -->|picks one tool| X[Tool: tables, schema, plan, benchmark, create index]
  X --> DB[(Working copy of SQLite)]
  X -->|v1 + feedback, v2: every result goes into the next prompt| M
  X -->|trimmed, gate: the latest 3 results| M
  X -->|pinned: the latest 3, plus the first plan and benchmark| M
  X -->|v1: result is only logged| L[Run log]
  M -->|final answer| C[Claim check in code]
  C --> S[Sentry trace, and an Issue if evidence was missing]
```

- The database is generated from a fixed seed: 6 tables, 420,000 orders and 1,048,741 order items, about 84 MB. Each run gets a fresh copy.
- The runner measures the query before and after the run by itself, outside the model loop.
- [`src/agent/claims.ts`](src/agent/claims.ts) compares the final answer with the real query plan and the recorded benchmarks. It is string and number matching, with no model involved.

## Quickstart

You need Node 24 and the [`claude` CLI](https://code.claude.com/docs), signed in. The agent calls the model through it. A run costs roughly $0.06 to $0.24.

```bash
npm install
cp .env.example .env      # optional: Sentry DSN, org slug and project ID
npm run seed              # build the database
npm run agent -- --mode naive
npm run agent -- --mode feedback
npm run agent -- --mode trimmed --query product
npm run agent -- --mode pinned --query product
npm run start             # dashboard at http://127.0.0.1:4310
```

Checks: `npm test`, `npm run typecheck`, `npm run summary`. New runs are added to `data/runs.json`, so they change the summary.

To browse the recorded runs without a Sentry account or the CLI, use the [hosted replay](https://chintanonweb.github.io/indexwitness/).

## Sentry setup

The model runs behind a CLI, so there is no SDK client to auto-instrument. [`src/agent/runner.ts`](src/agent/runner.ts) creates the spans by hand with `@sentry/node`, using the OpenTelemetry GenAI attribute names:

| Span | Key attributes |
| --- | --- |
| `gen_ai.invoke_agent` | agent name, total tokens, `app.run.grounded`, `app.run.model_calls_with_tool_results`, `app.evidence.*`, `app.claims.*`, `app.query.before_ms`, `app.query.after_ms` |
| `gen_ai.chat` | `gen_ai.input.messages`, `gen_ai.output.messages`, input, output and cache token counts, model |
| `gen_ai.execute_tool` | tool name, arguments, result. Plan and benchmark spans also carry `app.schema.stage` (`original` or `after_index`) and `app.schema.indexes`, so two plans from one run are easy to tell apart. Runs recorded so far do not have these two. |

`Sentry.setConversationId()` groups each run under **Explore → Agents → Conversations**. When an answer was written without all of the tool results, the run also raises a warning Issue, with the claimed and actual plans side by side. That check is cautious: it also flags pinned answers. `app.evidence.original_plan` (`present` or `missing`) is the sharper signal, and it works as a filter for a dashboard or a metric monitor:

```text
app.run.status:completed app.evidence.original_plan:missing
```

Runs recorded before this attribute was added do not have it. The monitor stayed quiet through 4 pinned answers, none of which invented a scan, and opened an Issue after the next v1 answer:

![Issue opened by the Sentry metric monitor](docs/screenshots/sentry-monitor-issue.png)

![Sentry dashboard grouping answers by whether the original plan was in the final input](docs/screenshots/sentry-dashboard-evidence.png)

Where to look:

- **Explore → Agents** for runs and conversations
- A trace's **Agent Activity** tab, then a chat span's **Input** tab, to see exactly what the model was given
- **Issues** for answers with missing evidence

| v1: last model call | Trimmed: last model call |
| --- | --- |
| ![v1 input has only the agent's own messages](docs/screenshots/sentry-v1-chat-input-no-tool-results.png) | ![Trimmed input has only the latest three tool results](docs/screenshots/sentry-trimmed-chat-input.png) |

With every result sent, the same tab [has a tool result after every step](docs/screenshots/sentry-v2-chat-input-tool-results.png), including the original plan and benchmark further up.

![Sentry Issue: 9 tool calls finished, 3 results in the final input, next to the claimed diagnosis and the actual plan](docs/screenshots/sentry-issue-missing-evidence.png)

## Limits

- One seed, two built-in queries, one model (`claude-sonnet-5`), 69 runs. Only 9 answers come from partial results, 5 without the original plan and 4 with it, because trimmed runs rarely finished within 10 steps.
- Pinning fixed the explanations, not the stalling: 8 of 12 pinned runs never answered.
- In one gated run (`run_my5jr5op_aa5d01`) the gate let an unsupported answer through on the last step. That was in the first 6 gated runs. The hole was then closed, and nothing leaked in the next 6.
- Feedback made the explanations match the evidence. It did not reliably make the queries faster.
- The v2 loop guard and evidence checklist never fired in these runs, so they are unproven.
- The claim check only catches a full scan of a named table, and only in the diagnosis and speedup note. `npm run check:misses` measures it on planted answers with known labels. The first version caught 5 of 24 invented scans in a set it had never seen. The current one, improved on a separate practice set and frozen before the test, catches 14 of 24, with 3 false alarms in 24 correct answers both times. Treat it as a tripwire. The scan counts in the results were also confirmed by reading all 38 answers against their plans. Closing remarks are not checked, and at least three are wrong (`run_my5gi2bf_41af6d`, `run_my5i16eu_90df76` and `run_my5ppkns_ac15a7`). Quoted timings match within 2% or 0.5 ms.
- The first two versions of the check raised false alarms on v2 answers. Claim fields were recomputed with the final version, so three older v2 traces in Sentry still carry them.
- Token counts and costs come from the CLI's usage report. Sentry's cost estimate is lower: the CLI figure was about 1.5x higher in the later runs compared, and about 2.3x higher in the first few.
- One early v1 run exists in Sentry but was made before runs were saved to disk, so it is not in the tables.

When the gate rejects an answer, the full text is kept in the run log and on its chat span. Runs recorded so far keep only the first 200 characters in the log.

Next tests (from the post's comments): reserve one extra call for a gate rewrite; check quoted plan lines and timings before shipping the answer, not after; render the deterministic parts of the report from verified data.

## License

[MIT](LICENSE)
