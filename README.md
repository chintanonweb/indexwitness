# IndexWitness

**Find the query plan. Prove the fix.**

IndexWitness is a TypeScript agent that tunes slow SQLite queries. It inspects a real database, reads the query plan, benchmarks the query, creates an index and writes a report. Every run is traced with [Sentry Agent Tracing](https://docs.sentry.io/product/agents/).

The repo ships three versions of the agent loop, because the first one has a bug that no outcome check can see:

- **v1 (naive)** runs its tools and logs the results, but never puts them in the next prompt.
- **v1 + feedback** is the same loop and prompt, with the tool results in the next prompt.
- **v2 (guarded)** adds a stricter prompt, an evidence checklist, a loop guard and a tighter token budget.

All three fix the query. v1 can't tell you why, so it makes up a reason.

**[Watch the demo (82 s)](https://chintanonweb.github.io/indexwitness/demo.mp4)** · **[Browse the recorded runs](https://chintanonweb.github.io/indexwitness/)**

![Dashboard showing a v1 run: 141.48x faster, but the claimed scan of order_items is not in the real plan](docs/screenshots/dashboard.png)

## Results

25 runs on two queries. `npm run summary` recomputes these numbers from [`data/runs.json`](data/runs.json). The second table shows medians, with the range in parentheses.

| | v1 | v1 + feedback | v2 |
| --- | --- | --- | --- |
| Model calls that saw a tool result | 0 of 96 | 54 of 60 | 81 of 90 |
| Answers that invented a table scan | **10 of 10** | **0 of 5** | **0 of 9** |
| Answers that quoted timings, all matching a benchmark | 0 of 10 | 5 of 5 | 9 of 9 |
| Runs that finished with an answer | 10 of 10 | 5 of 6 | 9 of 9 |

| Query and version | Runs | Run time | Tokens | Cost | Speedup |
| --- | --- | --- | --- | --- | --- |
| Revenue, v1 | 7 | 68.4 s | 16,648 | $0.0794 | 3.60x (3.28 to 3.71) |
| Revenue, v1 + feedback | 3 | 82.6 s | 24,938 | $0.1202 | 4.79x (4.75 to 5.02) |
| Revenue, v2 | 6 | 67.9 s | 26,834 | $0.1180 | 3.79x (3.31 to 5.33) |
| Product, v1 | 3 | 59.8 s | 12,289 | $0.0573 | 141.48x (136.78 to 156.83) |
| Product, v1 + feedback | 3 | 70.3 s | 21,400 | $0.0960 | 86.74x (71.80 to 147.51) |
| Product, v2 | 3 | 67.4 s | 24,358 | $0.1076 | 95.86x (95.13 to 147.28) |

"Revenue" is paid EU revenue over three months. "Product" is units sold for one product, added later to test the finding on a query not used while building the loop.

## How it works

```mermaid
flowchart LR
  T[Slow query] --> M[Model call]
  M -->|picks one tool| X[Tool: tables, schema, plan, benchmark, create index]
  X --> DB[(Working copy of SQLite)]
  X -->|v1 + feedback, v2: result goes into the next prompt| M
  X -->|v1: result is only logged| L[Run log]
  M -->|final answer| C[Claim check in code]
  C --> S[Sentry trace, and an Issue if ungrounded]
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
npm run agent -- --mode guarded --query product
npm run start             # dashboard at http://127.0.0.1:4310
```

Checks: `npm test`, `npm run typecheck`, `npm run summary`. New runs are added to `data/runs.json`, so they change the summary.

To browse the recorded runs without a Sentry account or the CLI, use the [hosted replay](https://chintanonweb.github.io/indexwitness/).

## Sentry setup

The model runs behind a CLI, so there is no SDK client to auto-instrument. [`src/agent/runner.ts`](src/agent/runner.ts) creates the spans by hand with `@sentry/node`, using the OpenTelemetry GenAI attribute names:

| Span | Key attributes |
| --- | --- |
| `gen_ai.invoke_agent` | agent name, total tokens, `app.run.grounded`, `app.run.model_calls_with_tool_results`, `app.claims.*`, `app.query.before_ms`, `app.query.after_ms` |
| `gen_ai.chat` | `gen_ai.input.messages`, `gen_ai.output.messages`, input, output and cache token counts, model |
| `gen_ai.execute_tool` | tool name, arguments, result |

`Sentry.setConversationId()` groups each run under **Explore → Agents → Conversations**. A completed run whose model never saw a tool result also raises a warning Issue, with the claimed and actual plans side by side.

Where to look:

- **Explore → Agents** for runs and conversations
- A trace's **Agent Activity** tab, then a chat span's **Input** tab, to see exactly what the model was given
- **Issues** for ungrounded answers

| v1: last model call | v2: last model call |
| --- | --- |
| ![v1 input has only the agent's own messages](docs/screenshots/sentry-v1-chat-input-no-tool-results.png) | ![v2 input has tool results](docs/screenshots/sentry-v2-chat-input-tool-results.png) |

![Sentry Issue with the claimed diagnosis next to the actual plan](docs/screenshots/sentry-issue-ungrounded.png)

## Limits

- One seed, two built-in queries, one model (`claude-sonnet-5`), 25 runs.
- Feedback made the explanations match the evidence. It did not reliably make the queries faster.
- The loop guard and the evidence checklist never fired in these runs, so they are unproven.
- The claim check only catches a full scan of a named table, and only in the diagnosis and speedup note. One v2 run (`run_my5gi2bf_41af6d`) mentions a scan of `orders` that did not happen in its closing remark, which is not checked. Quoted timings match within 2% or 0.5 ms.
- The first two versions of the check raised false alarms on v2 answers. Claim fields were recomputed with the final version, so three older v2 traces in Sentry still carry them.
- Token counts and costs come from the CLI's usage report. Sentry's cost estimate is lower: the CLI figure was about 1.5x higher in the later runs compared, and about 2.3x higher in the first few.
- One early v1 run exists in Sentry but was made before runs were saved to disk, so it is not in the tables.
