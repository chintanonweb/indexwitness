# Demo narration transcript

The 92-second demo has spoken narration plus on-screen captions, so it works with or without sound. Audio was generated with the macOS Samantha voice. Every number in the narration is from `data/runs.json` at the time of recording.

The dashboard shown in the live-run section is an earlier version (19 runs), from before the later experiments; the final card carries the 69-run totals: 16 of 16 answers without the original plan invented a scan, and 0 of 22 with it did.

| Time | Narration |
| --- | --- |
| 0:00–0:04 | This is IndexWitness: it tunes SQLite queries, and traces every step with Sentry. |
| 0:05–0:22 | Watch a real run, sped up four times. A query plan shows how SQLite runs the query, and an index lets it skip rows. The agent reads the plan, times the query, adds an index, then answers. Every tool call works. But here, the results are only logged. They never go back into the model's prompt. |
| 0:23–0:29 | It finished 3.7 times faster. It blames a full scan of orders. The real plan scanned only the small customers table. |
| 0:30–0:37 | A second query: units sold for one product. The agent blames a full scan of order_items. But SQLite read it through an index and scanned orders. |
| 0:38–0:44 | The evidence was right there: nine tool calls succeeded, and every result was marked never sent to the model. The agent saw none of them. |
| 0:45–0:52 | In Sentry: nine tool calls on the left. On the right, the model's input: the task and its own notes. No plan, no benchmark. So it guessed. |
| 0:53–0:59 | Version two sends every result back. Same model. The input holds the plans and timings, and the answer matches the evidence. |
| 1:00–1:08 | Keeping only the last three results seems fair. But the original plan and first benchmark are gone. The model invents the before, and blames the wrong table. Every finished trimmed answer did this. |
| 1:09–1:17 | So the runner checks the trace itself. Green steps with missing evidence raise a Sentry Issue, with the claim beside the real plan. And a Sentry monitor watches new runs on its own. |
| 1:18–1:25 | Across sixty-nine runs, with the plan in the prompt: zero invented scans in twenty-two answers, against sixteen of sixteen without it. |
| 1:25–1:32 | The lesson: check what was in the model's final input, not just what your tools returned. Code and the live replay are linked below. |

On-screen captions (also burned into the video):

- 0:05–0:23 — Live run of v1, shown at 4x speed. Every tool call succeeds. The results are logged, but never sent back to the model.
- 0:23–0:30 — Run finished: 3.71x faster. The answer reports a full scan of orders. The real plan has no such scan.
- 0:30–0:38 — A second query: 141x faster, same problem. The answer blames a full scan of order_items. SQLite was using an index.
- 0:38–0:45 — The evidence was right there. Every result was marked: never sent to the model.
- 0:45–0:53 — Sentry, v1: input of the last model call. Nine tool calls ran, but the input holds only the task and the agent's own messages.
- 0:53–1:00 — Sentry, v2: input of the last model call. Same tools and model. Now the plans and timings are in the prompt.
- 1:00–1:09 — Sentry, trimmed run: only the last 3 of 9 results. Its own note still says "scanning all orders". Its final answer blames order_items.
- 1:09–1:18 — Sentry Issue: claimed against actual. A run with no evidence now raises an Issue, even when every step succeeded.
- 1:18–1:25 — v2: the answer matches the plan. Every timing it quotes matches a benchmark from the same run.
- 1:25–1:32 — Answers that invented a table scan: original query plan missing, 16 of 16; original query plan present, 0 of 22.

Plain-language glossary:

- **Query plan**: the steps SQLite takes to answer a query. `SCAN` means it reads a table row by row; `SEARCH ... USING INDEX` means it jumps through an index.
- **Index**: a sorted lookup structure on one or more columns. It can replace reading every row, at the cost of disk space and slower writes.
- **Tool call / tool result**: one request from the agent to a program (here, SQLite), and what that program returns.
- **Model input**: the messages sent to the LLM on one call. If a tool result is not in that input, the model did not see it.
- **Sentry Issue**: an alert group opened by an error, a warning, or a metric monitor. Here the runner raises one when an answer is written without all of its tool results.
