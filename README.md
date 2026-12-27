# IndexWitness

**Find the query plan. Prove the fix.**

IndexWitness is a TypeScript agent that tunes slow SQLite queries. It inspects a real database, reads the query plan, benchmarks the query, creates an index and writes a report. Every run is traced with [Sentry Agent Tracing](https://docs.sentry.io/product/agents/).

It is also a small experiment. The repo ships five versions of the agent loop that differ in how much tool output reaches the model:

| Version | `--mode` | What reaches the model |
| --- | --- | --- |
| v1 | `naive` | No tool results. They are only logged. This is the deliberate baseline. |
| v1 + feedback | `feedback` | Every tool result, with the same prompt as v1. |
| Trimmed | `trimmed` | Only the latest 3 tool results, to save tokens. |
| Trimmed + gate | `gated` | As trimmed, but a final answer is rejected until every result has been in its input. |
| v2 | `guarded` | Every tool result, plus a stricter prompt, an evidence checklist, a loop guard and a tighter token budget. |

The step limit is 10 for the first three, 12 with the gate and 11 for v2. A normal run is nine tool calls and an answer.

Every version usually makes the query much faster. Answers written without all of the tool results invent the reason.

**[Watch the demo (92 s)](https://chintanonweb.github.io/indexwitness/demo.mp4)** · **[Browse the recorded runs](https://chintanonweb.github.io/indexwitness/)**

![Dashboard with the five versions and a v1 run: 141.48x faster, but the claimed scan of order_items is not in the real plan](docs/screenshots/dashboard-five-versions.png)

## Results

53 runs on two queries, 33 of which finished with an answer:

| Tool results in the final model call | Answers | Invented a table scan |
| --- | --- | --- |
| None (v1) | 10 | **10** |
| Some (trimmed) | 5 | **5** |
| All of them | 18 | **0** |

By version:

| | v1 | v1 + feedback | Trimmed | Trimmed + gate | v2 |
| --- | --- | --- | --- | --- | --- |
| Runs that finished with an answer | 10 of 10 | 5 of 6 | 4 of 16 | 5 of 12 | 9 of 9 |
| Answers that invented a table scan | 10 of 10 | 0 of 5 | 4 of 4 | 1 of 5 | 0 of 9 |
| Model calls that saw a tool result | 0 of 96 | 54 of 60 | 144 of 160 | 129 of 141 | 81 of 90 |
| Tokens per run (mean) | 15,326 | 23,180 | 19,566 | 25,483 | 26,338 |
| Tokens per finished answer | 15,326 | 27,816 | 78,264 | 61,159 | 26,338 |

In trimmed and full-feedback runs alike, 90% of model calls saw a tool result. They differ in whether the final call had all of them.

Median time, tokens, cost and speedup per run (range in parentheses), including runs that never answered:

| Query and version | Runs | Run time | Tokens | Cost | Speedup |
| --- | --- | --- | --- | --- | --- |
| Revenue, v1 | 7 | 68.4 s | 16,648 | $0.0794 | 3.60x (3.28 to 3.71) |
| Revenue, v1 + feedback | 3 | 82.6 s | 24,938 | $0.1202 | 4.79x (4.75 to 5.02) |
| Revenue, trimmed | 8 | 80.0 s | 20,766 | $0.1012 | 5.10x (3.58 to 5.28) |
| Revenue, trimmed + gate | 6 | 101.7 s | 27,573 | $0.1396 | 4.12x (3.19 to 5.79) |
| Revenue, v2 | 6 | 67.9 s | 26,834 | $0.1180 | 3.79x (3.31 to 5.33) |
| Product, v1 | 3 | 59.8 s | 12,289 | $0.0573 | 141.48x (136.78 to 156.83) |
| Product, v1 + feedback | 3 | 70.3 s | 21,400 | $0.0960 | 86.74x (71.80 to 147.51) |
| Product, trimmed | 8 | 75.4 s | 18,188 | $0.0865 | 98.09x (1.15 to 160.70) |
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
  X -->|trimmed, gate: only the latest 3 results| M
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
| `gen_ai.execute_tool` | tool name, arguments, result |

`Sentry.setConversationId()` groups each run under **Explore → Agents → Conversations**. When an answer was written without all of the tool results, the run also raises a warning Issue, with the claimed and actual plans side by side.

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

- One seed, two built-in queries, one model (`claude-sonnet-5`), 53 runs, one trimming rule. Only 5 answers come from partial results, because trimmed runs rarely finished within 10 steps.
- In one gated run (`run_my5jr5op_aa5d01`) the gate let an unsupported answer through on the last step. That was in the first 6 gated runs. The hole was then closed, and nothing leaked in the next 6.
- Feedback made the explanations match the evidence. It did not reliably make the queries faster.
- The v2 loop guard and evidence checklist never fired in these runs, so they are unproven.
- The claim check only catches a full scan of a named table, and only in the diagnosis and speedup note. Closing remarks are not checked, and at least two are wrong (`run_my5gi2bf_41af6d` and `run_my5i16eu_90df76`). Quoted timings match within 2% or 0.5 ms.
- The first two versions of the check raised false alarms on v2 answers. Claim fields were recomputed with the final version, so three older v2 traces in Sentry still carry them.
- Token counts and costs come from the CLI's usage report. Sentry's cost estimate is lower: the CLI figure was about 1.5x higher in the later runs compared, and about 2.3x higher in the first few.
- One early v1 run exists in Sentry but was made before runs were saved to disk, so it is not in the tables.

## License

[MIT](LICENSE)
