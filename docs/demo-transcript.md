# Demo narration transcript

The 92-second demo has spoken narration plus on-screen captions, so it works with or without sound. The narration is a synthetic voice (Kokoro, voice `af_heart`). Its numbers come from `data/runs.json`.

The dashboard shown in the live-run section is an earlier version (19 runs), from before the later experiments; the final card carries the 69-run totals: 16 of 16 answers without the original plan invented a scan, and 0 of 22 with it did.

| Time | Narration |
| --- | --- |
| 0:00 to 0:05 | This is IndexWitness, an agent that speeds up slow database queries. |
| 0:05 to 0:23 | Here's a real run, at four times normal speed. The agent looks at the tables, reads the query plan, times the query, and adds an index. Every step works. But I left one thing out on purpose: the results are saved to a log, and the agent never gets to see them. |
| 0:23 to 0:30 | The query is now 3.7 times faster. But the full scan it blames never happened. |
| 0:30 to 0:38 | Same story on a second query. It's 141 times faster, and the agent blames the wrong table again. |
| 0:38 to 0:45 | The evidence was right there. It just never reached the model. |
| 0:45 to 0:53 | Sentry shows it clearly. Nine tool calls on the left. On the right, the model is only reading its own notes. |
| 0:53 to 1:00 | This version gets every result back. Now the explanation matches the real plan. |
| 1:00 to 1:09 | Now the sneaky one. To save tokens, I kept only the last three results. The original plan is gone, so the agent makes one up. |
| 1:09 to 1:18 | So missing evidence now raises an issue in Sentry, with the agent's claim right next to the real plan. |
| 1:18 to 1:25 | With the original plan in the prompt, none of the twenty-two answers invented a scan. |
| 1:25 to 1:32 | Without it, all sixteen did. So check what your model actually saw. |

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
