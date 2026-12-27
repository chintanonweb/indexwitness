# Demo narration transcript

The 92-second demo has spoken narration plus on-screen captions. Audio was generated with the macOS Samantha voice. Every number in the narration is from `data/runs.json` at the time of recording.

The dashboard shown in the live-run section is an earlier version (19 runs), from before the later experiments; the final card carries the 69-run totals: 16 of 16 answers without the original plan invented a scan, and 0 of 22 with it did.

| Time | Narration |
| --- | --- |
| 0:00–0:04 | This is IndexWitness: it tunes SQLite queries, and traces every step with Sentry. |
| 0:05–0:22 | Watch a real run, sped up four times. The agent lists tables, reads their schemas, checks the query plan, benchmarks the query, creates an index, then writes its answer. Every tool call works. But in this first version, tool results are only logged. They never go back into the model's prompt. |
| 0:23–0:29 | It finished 3.7 times faster, and blames a full scan of orders. The real plan scanned the small customers table instead. |
| 0:30–0:37 | A second query: units sold for one product. The agent blames a full scan of order_items. But SQLite read it through an index and scanned orders. |
| 0:38–0:44 | The evidence was right there: nine tool calls succeeded, and every result was marked never sent to the model. The agent saw none of them. |
| 0:45–0:52 | In Sentry: nine tool calls on the left. On the right, the model's input: the task and its own notes. No plan, no benchmark. So it guessed. |
| 0:53–0:59 | Version two sends every result back. Same model. The input holds the plans and timings, and the answer matches the evidence. |
| 1:00–1:08 | Keeping only the last three results seems fair. But the original plan and first benchmark are gone. The model invents the before, and blames the wrong table. Every finished trimmed answer did this. |
| 1:09–1:17 | So the runner checks the trace itself. Green steps with missing evidence raise a Sentry Issue, with the claim beside the real plan. And a metric monitor does this for new runs, on its own. |
| 1:18–1:25 | Across sixty-nine runs, with the plan in the prompt: zero invented scans in twenty-two answers, against sixteen of sixteen without it. |
| 1:25–1:32 | The lesson: check what was in the model's final input, not just what your tools returned. Code and the live replay are linked below. |

On-screen captions:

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
