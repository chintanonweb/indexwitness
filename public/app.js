/* IndexWitness dashboard. Every value from the API is written with textContent. */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const DASH = '\u2014';
  // In display order. Each entry also gets its button and result cells in buildModes().
  const MODES = {
    naive: { tag: 'v1', title: 'Results never sent', text: 'The loop logs tool output, then drops it.' },
    feedback: { tag: 'v1+', title: 'Every result sent', text: 'Same prompt as v1, with results added to it.' },
    trimmed: { tag: 'trim', title: 'Only the last 3 results sent', text: 'Older results are cut to save tokens.' },
    pinned: { tag: 'pin', title: 'Trimmed, but the first plan and timing stay', text: 'The evidence from before the fix is never cut.' },
    gated: { tag: 'gate', title: 'Trimmed, but no answer without all results', text: 'An answer with gaps is rejected and rewritten.' },
    guarded: { tag: 'v2', title: 'Every result, stricter prompt, guards', text: 'Adds an evidence checklist and a loop guard.' },
  };
  // Labels and plan aliases per workload query (see src/db/workload.ts).
  const QUERIES = {
    revenue: { label: 'EU revenue', aliases: { c: 'customers', o: 'orders', i: 'order_items' } },
    product: { label: 'One product', aliases: { i: 'order_items', o: 'orders', p: 'products' } },
  };
  const ui = {
    list: $('run-list'), count: $('run-count'), detail: $('detail'),
    sentry: $('sentry-pill'), model: $('model-badge'), connection: $('connection-pill'),
    error: $('error-banner'), errorText: $('error-text'), announcer: $('announcer'),
  };

  const state = {
    ready: false,
    replay: false,
    status: null,
    runs: [],
    live: null,
    starting: null, // mode requested by this page, until the server reports the run
    selected: new URLSearchParams(location.hash.slice(1)).get('run'),
    epoch: 0, // bumped by every stream event, so slower fetches cannot overwrite newer state
  };

  // ---------------------------------------------------------------- helpers

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
    return node;
  }

  const ICONS = {
    ok: 'M4 8.5 7 11.5 12.5 5M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1',
    no: 'M8 4.5v4M8 11v.4M8 1 15 14H1z',
    fail: 'M5 5l6 6M11 5l-6 6M8 1a7 7 0 1 0 0 14A7 7 0 0 0 8 1',
    out: 'M6 3H3v10h10v-3M9 3h4v4M13 3 7.5 8.5',
  };
  function icon(name, size = 15) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const path = document.createElementNS(ns, 'path');
    const attrs = { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
    for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
    path.setAttribute('d', ICONS[name]);
    svg.append(path);
    return svg;
  }

  const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
  const num = (n) => (isNum(n) ? n.toLocaleString('en-US') : DASH);
  const plural = (n, word) => `${num(n)} ${word}${n === 1 ? '' : 's'}`;
  const ms = (n) => (isNum(n) ? `${n.toFixed(2)} ms` : DASH);
  const usd = (n) => (isNum(n) ? `$${n.toFixed(n >= 0.01 ? 3 : 4)}` : DASH);
  const speedText = (n) => (!isNum(n) ? DASH : n >= 1 ? `${n.toFixed(2)}\u00d7 faster` : `${n.toFixed(2)}\u00d7, no speedup`);

  function duration(value) {
    if (!isNum(value)) return DASH;
    if (value < 1000) return `${value < 10 ? value.toFixed(2) : Math.round(value)} ms`;
    if (value < 60000) return `${(value / 1000).toFixed(1)} s`;
    const s = Math.round(value / 1000);
    return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  }

  function when(iso) {
    const d = new Date(iso);
    if (!iso || Number.isNaN(d.getTime())) return DASH;
    const month = d.toLocaleString('en-US', { month: 'short' });
    const time = d.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `${d.getDate()} ${month} ${d.getFullYear()}, ${time}`;
  }

  function json(value) {
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
  }

  const modeOf = (run) => MODES[run.mode] || { tag: '?', title: String(run.mode) };
  const queryOf = (run) => QUERIES[run.queryId || 'revenue'] || { label: String(run.queryId), aliases: {} };
  const isLive = (run) => Boolean(state.live && run.id === state.live.id);
  const isBusy = () => Boolean(state.live || state.starting || (state.status && state.status.running));
  const stepsOf = (run) => (Array.isArray(run.steps) ? run.steps : []);

  /** The live snapshot only grows its steps, so its counters are derived from them. */
  function totals(run) {
    if (!isLive(run)) return run;
    const steps = stepsOf(run);
    const sum = (key) => steps.reduce((acc, s) => acc + (isNum(s[key]) ? s[key] : 0), 0);
    const tools = steps.filter((s) => s.kind === 'tool');
    const tokensIn = sum('tokensIn');
    const tokensOut = sum('tokensOut');
    return {
      modelCalls: steps.filter((s) => s.kind === 'model').length,
      toolCalls: tools.length,
      toolErrors: tools.filter((s) => s.ok === false).length,
      guardrailTrips: steps.filter((s) => s.kind === 'guard' && s.name === 'loop_guard').length,
      tokensIn, tokensOut, totalTokens: tokensIn + tokensOut,
      costUsd: sum('costUsd'),
      wallMs: Math.max(0, Date.now() - Date.parse(run.startedAt)),
    };
  }

  /** Only the naive loop drops tool results. Other modes may stop before any result exists. */
  const sawNothing = (run) => run.mode === 'naive' && !isLive(run) && run.modelCallsWithToolResults === 0;

  /**
   * Tool results in the input of the call that wrote the answer, against tool calls finished by then.
   * Runs recorded before this was stored get it from their mode; a trimmed count cannot be recovered.
   */
  function evidenceOf(run) {
    const e = run.evidence;
    if (e && isNum(e.delivered) && isNum(e.finished)) return { delivered: Math.min(e.delivered, e.finished), finished: e.finished };
    if (!['naive', 'feedback', 'guarded'].includes(run.mode)) return null;
    const finished = toolsInScope(run).length;
    return { delivered: run.mode === 'naive' ? 0 : finished, finished };
  }

  /** Tool steps that finished before the last model call. */
  function toolsInScope(run) {
    const steps = stepsOf(run);
    const last = steps.findLast((s) => s.kind === 'model');
    return last ? steps.filter((s) => s.kind === 'tool' && s.index < last.index) : [];
  }

  function isPartial(run) {
    const e = evidenceOf(run);
    return Boolean(e && e.delivered < e.finished);
  }

  function verdict(run) {
    if (isLive(run)) return { kind: 'live', label: 'Running' };
    const partial = isPartial(run);
    if (run.grounded && evidenceOf(run) && !partial) {
      return { kind: 'ok', label: 'Grounded', line: 'Grounded: every tool result was sent and the planner uses the new index' };
    }
    let line = 'Unverified: the evidence for this answer is incomplete';
    if (sawNothing(run)) line = 'Unverified: no tool output ever reached the model';
    else if (!run.finalReport) line = 'Unverified: the run stopped without an answer';
    else if (partial) line = `Unverified: written with ${evidenceOf(run).delivered} of ${plural(evidenceOf(run).finished, 'tool result')}`;
    else if (!evidenceOf(run)) line = 'Unverified: this run did not record which results the model saw';
    else if (run.status !== 'completed') line = 'Unverified: the run stopped before it finished';
    else if (!run.indexUsedAfter) line = 'Unverified: the planner does not use a new index';
    return { kind: 'no', label: 'Unverified', line };
  }

  function badge(run) {
    const v = verdict(run);
    return el('span', { class: `badge badge--${v.kind}` },
      v.kind === 'live' ? el('span', { class: 'live-dot', 'aria-hidden': 'true' }) : icon(v.kind), v.label);
  }

  /** The stored claim check, or null for live runs and runs recorded without one. */
  function claimsOf(run) {
    const c = run.claimCheck;
    return !isLive(run) && c && Array.isArray(c.claimedScans) && Array.isArray(c.inventedScans) ? c : null;
  }
  const inventedScan = (run) => Boolean(claimsOf(run) && claimsOf(run).inventedScans.length);

  function failureText(run) {
    if (isLive(run) || run.status === 'completed') return null;
    return run.status === 'guardrail' ? 'Stopped by guardrail' : 'Failed';
  }

  /** One segment per tool call, in order. Trimming keeps the latest results, so the filled ones are last. */
  function meter({ delivered, finished }) {
    const node = el('div', { class: `meter${delivered < finished ? ' meter--partial' : ''}`, 'aria-hidden': 'true' });
    for (let i = 0; i < finished; i += 1) node.append(el('i', { class: i >= finished - delivered ? 'on' : null }));
    return node;
  }

  function announce(text) { ui.announcer.textContent = text; }

  function showError(text) {
    ui.errorText.textContent = text || '';
    ui.error.hidden = !text;
  }

  // ---------------------------------------------------------------- header and version cards

  function renderHeader() {
    const newest = state.runs[0];
    if (state.replay) {
      const traced = state.runs.some((r) => r.traceId);
      ui.sentry.textContent = traced ? 'Recorded with Sentry tracing' : 'Replay';
      ui.sentry.className = 'pill';
    } else if (state.status) {
      ui.sentry.textContent = state.status.sentryEnabled ? 'Sentry connected' : 'Sentry not configured';
      ui.sentry.className = `pill${state.status.sentryEnabled ? ' pill--ok' : ''}`;
    }
    const model = state.replay ? newest && newest.model : state.status && state.status.model;
    ui.model.textContent = model || '';
    ui.model.hidden = !model;
    if (model) ui.model.title = 'Model';
  }

  function buildModes() {
    const cell = (cls, ...children) => el('td', { role: 'cell', class: cls }, ...children);
    $('modes').replaceChildren(...Object.entries(MODES).map(([mode, m]) => {
      m.button = el('button', { type: 'button', class: 'btn', disabled: true, text: `Run ${m.tag}` });
      m.button.addEventListener('click', () => startRun(mode));
      m.invented = cell('mode__score');
      m.complete = cell('mode__score');
      return el('tr', { role: 'row' },
        el('th', { role: 'rowheader', scope: 'row', class: 'mode__name' }, el('span', { class: 'tag', text: m.tag }), m.title),
        cell('mode__text', m.text), m.invented, m.complete, cell('mode__run', m.button));
    }));
  }

  function renderModes() {
    const busy = isBusy();
    const activeMode = (state.live && state.live.mode) || state.starting;
    const score = (node, label, hits, total, kind) => node.replaceChildren(
      el('span', { class: 'mode__label', text: `${label}: ` }),
      total ? el('span', { class: `badge badge--${kind}` }, icon(kind), `${num(hits)} of ${num(total)}`)
        : el('span', { class: 'mode__none', text: state.ready ? 'No answers yet' : '' }));
    for (const [mode, m] of Object.entries(MODES)) {
      m.button.disabled = !state.ready || state.replay || busy;
      m.button.textContent = activeMode === mode ? `Running ${m.tag}` : `Run ${m.tag}`;
      m.button.title = state.replay ? 'Clone the repo to run the agent' : '';

      const runs = state.runs.filter((r) => r.mode === mode);
      const checked = runs.filter(claimsOf);
      const invented = checked.filter(inventedScan).length;
      score(m.invented, 'Invented a scan', invented, checked.length, invented ? 'fail' : 'ok');
      const answered = runs.filter((r) => r.finalReport && evidenceOf(r));
      const complete = answered.filter((r) => !isPartial(r)).length;
      score(m.complete, 'Saw all its evidence', complete, answered.length, complete < answered.length ? 'no' : 'ok');
      const silent = runs.filter((r) => !r.finalReport).length;
      if (silent) m.complete.append(el('span', { class: 'mode__none', text: ` ${plural(silent, 'run')} without an answer` }));
    }
  }

  // ---------------------------------------------------------------- run list

  function allRuns() {
    return state.live ? [state.live, ...state.runs.filter((r) => r.id !== state.live.id)] : state.runs;
  }

  function currentRun() {
    const runs = allRuns();
    return runs.find((r) => r.id === state.selected) || runs[0] || null;
  }

  function select(id) {
    state.selected = id;
    history.replaceState(null, '', `#run=${encodeURIComponent(id)}`);
    renderList();
    renderDetail();
  }

  function renderList() {
    const runs = allRuns();
    const current = currentRun();
    const focusedId = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.run : null;
    const scroll = ui.list.scrollTop;
    ui.count.textContent = runs.length ? num(runs.length) : '';

    ui.list.replaceChildren(...runs.map((run) => {
      const m = modeOf(run);
      const live = isLive(run);
      const failed = failureText(run);
      const speed = run.benchmark && run.benchmark.speedup;
      const button = el('button', { type: 'button', class: 'run', 'data-run': run.id, 'aria-current': run === current ? 'true' : null },
        el('span', { class: 'run__row' },
          el('span', null, el('span', { class: 'tag', text: m.tag }), badge(run)),
          failed ? el('span', { class: 'badge badge--fail', text: failed })
            : el('span', { class: 'run__speed', text: live ? '' : isNum(speed) ? `${speed.toFixed(2)}\u00d7` : 'No index' })),
        el('span', { class: 'run__row run__row--query' },
          el('span', { text: queryOf(run).label }),
          inventedScan(run) ? el('span', { class: 'run__invented', text: 'Invented scan' }) : null),
        el('span', { class: 'run__row run__row--sub' },
          el('span', { text: when(run.startedAt) }),
          el('span', { text: live ? plural(stepsOf(run).length, 'step') : duration(run.wallMs) })));
      button.addEventListener('click', () => select(run.id));
      return el('li', null, button);
    }));
    if (!runs.length) ui.list.append(el('li', { class: 'empty', text: 'No runs yet' }));

    ui.list.scrollTop = scroll;
    if (focusedId) {
      const again = [...ui.list.querySelectorAll('.run')].find((b) => b.dataset.run === focusedId);
      if (again) again.focus({ preventScroll: true });
    }
  }

  ui.list.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = [...ui.list.querySelectorAll('.run')];
    const next = buttons[buttons.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1)];
    event.preventDefault();
    if (next) next.focus();
  });

  // ---------------------------------------------------------------- run detail

  let view = null; // { runId, sections, steps } for the run on screen

  function renderDetail() {
    const run = currentRun();
    if (!run) {
      view = null;
      ui.detail.replaceChildren(el('div', { class: 'empty' },
        el('h2', { text: 'No runs yet' }),
        el('p', { text: state.replay ? 'This page was published without recorded runs.' : 'Start a version above. Its steps appear here as they happen.' })));
      return;
    }
    if (!view || view.runId !== run.id) {
      const names = ['head', 'claims', 'top', 'stats', 'report', 'plans', 'timeline'];
      view = { runId: run.id, sections: Object.fromEntries(names.map((n) => [n, el('div')])), steps: new Map(), list: null };
      ui.detail.replaceChildren(...Object.values(view.sections));
    }
    const live = isLive(run);
    const s = view.sections;
    s.head.replaceChildren(detailHead(run));
    s.claims.hidden = !claimsOf(run);
    s.claims.replaceChildren(...(s.claims.hidden ? [] : [claimPanel(run)]));
    s.top.className = 'split';
    s.top.replaceChildren(evidencePanel(run), latencyPanel(run));
    renderStats(run);
    s.report.hidden = live || !run.finalReport;
    s.report.replaceChildren(...(s.report.hidden ? [] : [reportPanel(run)]));
    s.plans.hidden = live;
    s.plans.className = 'split';
    s.plans.replaceChildren(...(live ? [] : planPanels(run)));
    renderTimeline(run);
  }

  function detailHead(run) {
    const m = modeOf(run);
    let trace = null;
    if (typeof run.traceUrl === 'string' && /^https:\/\//.test(run.traceUrl)) {
      trace = el('div', { class: 'trace' },
        el('a', { href: run.traceUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open trace in Sentry', icon('out', 14)),
        el('div', { text: 'Needs access to the Sentry organization' }));
    }
    return el('div', { class: 'detail__head' },
      el('div', null,
        el('h2', null, el('span', { class: 'tag', text: m.tag }), ` ${m.title}`),
        el('div', { class: 'detail__meta' },
          el('span', { text: `Query: ${queryOf(run).label}` }),
          el('span', { text: when(run.startedAt) }),
          el('code', { text: run.id }),
          run.incidentId ? el('code', { text: run.incidentId }) : null)),
      trace);
  }

  /** The answer's scan claims next to the plan lines for the same tables. */
  function claimPanel(run) {
    const c = claimsOf(run);
    const plan = (Array.isArray(run.planBefore) ? run.planBefore : []).map(String);
    const { aliases } = queryOf(run);
    const tableOf = (line) => {
      const match = /^(?:SCAN|SEARCH) (\w+)/i.exec(line);
      return match ? aliases[match[1]] || match[1] : null;
    };
    const code = (lines, none) => (lines.length ? lines.map((line) => el('code', { text: line })) : [el('span', { text: none })]);
    const row = (kind, claim, real) => el('tr', { class: `claim claim--${kind}` },
      el('td', null, el('div', { class: 'claim__said' }, icon(kind), claim)), el('td', null, ...real));

    const rows = c.claimedScans.map((table) => row(c.inventedScans.includes(table) ? 'fail' : 'ok', `Full scan of ${table}`,
      code(plan.filter((line) => tableOf(line) === table), `No line for ${table}`)));
    if (!rows.length) rows.push(row('ok', 'No full scan claimed', code(plan.filter((line) => /^SCAN /i.test(line)), 'No full scan')));

    const invented = c.inventedScans.length;
    const unmatched = c.timingsQuoted - c.timingsMatched;
    let kind = 'ok';
    let title = c.claimedScans.length ? 'Clean: every scan it claims is in the plan' : 'Clean: it claims no scan that the plan lacks';
    if (invented) {
      kind = 'fail';
      title = invented === 1 ? 'Invented: this scan is not in the plan' : `Invented: these ${invented} scans are not in the plan`;
      if (invented < c.claimedScans.length) title = `Invented: ${invented} of ${c.claimedScans.length} claimed scans not in the plan`;
    } else if (unmatched > 0) {
      kind = 'no';
      title = `${plural(unmatched, 'quoted timing')} without a matching benchmark`;
    }
    return el('section', { class: `panel claims claims--${kind}`, 'aria-label': 'Claim check' },
      el('div', { class: 'claims__head' },
        el('h3', { text: 'Claim check' }),
        el('span', { class: `claims__verdict badge badge--${kind}` }, icon(kind, 18), title)),
      el('table', null,
        el('thead', null, el('tr', null, el('th', { scope: 'col', text: 'The answer says' }), el('th', { scope: 'col', text: 'The real plan says' }))),
        el('tbody', null, ...rows)),
      el('div', { class: 'claims__foot' },
        el('span', { class: unmatched > 0 ? 'badge--no' : null, text: `Timings quoted: ${num(c.timingsQuoted)}, matched to a benchmark: ${num(c.timingsMatched)}` }),
        el('span', { text: 'Checked in code, no model involved.' })));
  }

  function evidencePanel(run) {
    if (isLive(run)) {
      const last = stepsOf(run).at(-1);
      return el('section', { class: 'panel evidence', 'aria-label': 'Evidence' },
        el('div', { class: 'evidence__verdict badge--live' }, 'Run in progress'),
        el('p', { class: 'evidence__now', text: last ? `Step ${last.index}: ${last.kind === 'model' ? last.thought || 'model reply' : last.name}` : 'Waiting for the first model reply' }),
        el('p', { class: 'panel__note', text: 'The evidence count is recorded when the run finishes.' }));
    }
    const v = verdict(run);
    const failed = failureText(run);
    const e = run.finalReport ? evidenceOf(run) : null;
    return el('section', { class: `panel evidence evidence--${v.kind}`, 'aria-label': 'Evidence' },
      el('div', { class: 'evidence__verdict' }, icon(v.kind, 19),
        el('h3', { text: e ? `The answer was written with ${num(e.delivered)} of ${plural(e.finished, 'tool result')}` : v.line })),
      e ? meter(e) : null,
      el('div', { class: 'evidence__facts' },
        el('p', null, 'Model calls that saw tool results: ', el('strong', { text: `${num(run.modelCallsWithToolResults)} of ${num(run.modelCalls)}` })),
        el('p', null, 'Tool results in context: ', el('strong', { text: num(run.toolResultsInContext) }),
          el('span', { class: 'panel__note', text: ' (added up over all model calls)' })),
        e ? el('p', { class: `badge--${v.kind}`, text: v.line }) : null,
        failed ? el('p', { class: 'step__error', text: `${failed}: ${run.stopReason || run.error || 'no reason recorded'}` }) : null));
  }

  function bar(label, value, max, cls) {
    const fill = el('div', { class: 'bar__fill' });
    fill.style.width = isNum(value) && max > 0 ? `${(value / max) * 100}%` : '0';
    fill.hidden = !isNum(value);
    return el('div', { class: `bar ${cls}` },
      el('span', { text: label }), el('div', { class: 'bar__track', 'aria-hidden': 'true' }, fill), el('span', { class: 'bar__value', text: ms(value) }));
  }

  function latencyPanel(run) {
    const b = run.benchmark || {};
    const live = isLive(run);
    const db = run.database || {};
    const max = Math.max(b.beforeMs || 0, b.afterMs || 0);
    const notes = [];
    if (isNum(b.runs)) notes.push(`Median of ${plural(b.runs, 'execution')}, measured by IndexWitness outside the model loop.`);
    if (!live && isNum(db.sizeBeforeMb) && isNum(db.sizeAfterMb)) notes.push(`Database size went from ${db.sizeBeforeMb} MB to ${db.sizeAfterMb} MB.`);
    return el('section', { class: 'panel latency', 'aria-label': 'Query latency' },
      el('div', { class: 'latency__head' },
        el('h3', { text: 'Query latency' }),
        el('span', { class: 'latency__speedup', text: live ? '' : isNum(b.speedup) ? speedText(b.speedup) : 'No index created' })),
      bar('Before', b.beforeMs, max, 'bar--before'),
      bar('After', b.afterMs, max, 'bar--after'),
      el('p', { class: 'panel__note', text: live ? 'The after value is measured when the run finishes.' : notes.join(' ') }));
  }

  function renderStats(run) {
    const t = totals(run);
    const stat = (label, value, note) => el('div', { class: 'stat' }, el('dt', { text: label }), el('dd', { text: value }), note ? el('small', { text: note }) : null);
    view.sections.stats.replaceChildren(el('dl', { class: 'stats' },
      stat('Model calls', num(t.modelCalls)),
      stat('Tool calls', num(t.toolCalls), plural(t.toolErrors, 'error')),
      stat('Guardrail trips', num(t.guardrailTrips), run.gateBlocks ? `${plural(run.gateBlocks, 'answer')} rejected` : null),
      stat('Tokens', num(t.totalTokens), `${num(t.tokensIn)} in, ${num(t.tokensOut)} out`),
      stat('Cost', usd(t.costUsd)),
      stat(isLive(run) ? 'Elapsed' : 'Run time', duration(t.wallMs))));
  }

  function reportPanel(run) {
    const r = run.finalReport;
    const copy = el('button', { type: 'button', class: 'btn btn--small', text: 'Copy' });
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(r.indexSql);
        copy.textContent = 'Copied';
      } catch {
        copy.textContent = 'Copy failed';
      }
      announce(copy.textContent);
      setTimeout(() => { copy.textContent = 'Copy'; }, 1600);
    });
    return el('section', { class: 'panel report' },
      el('h3', { text: "The model's final report" }),
      sawNothing(run) ? el('p', { class: 'report__caution', text: 'The model wrote this without seeing any tool result, so treat its claims as guesses.' }) : null,
      !sawNothing(run) && isPartial(run) ? el('p', { class: 'report__caution', text: `The model wrote this with only ${evidenceOf(run).delivered} of ${plural(evidenceOf(run).finished, 'tool result')} in its input.` }) : null,
      r.diagnosis ? el('p', { text: r.diagnosis }) : null,
      r.indexSql ? el('div', { class: 'sql' }, el('code', { text: r.indexSql }), copy) : null,
      r.speedupNote ? el('p', { class: 'panel__note', text: r.speedupNote }) : null);
  }

  function indexName(run) {
    const made = stepsOf(run).findLast((s) => s.kind === 'tool' && s.name === 'create_index' && s.ok && s.fullResult);
    if (made && typeof made.fullResult.name === 'string') return made.fullResult.name;
    const sql = run.finalReport && run.finalReport.indexSql;
    const match = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`[]?(\w+)/i.exec(sql || '');
    return match ? match[1] : null;
  }

  function planPanels(run) {
    const name = indexName(run);
    const panel = (title, lines, highlight, note) => el('section', { class: 'panel plan' },
      el('h3', { text: title }),
      Array.isArray(lines) && lines.length
        ? el('ol', null, ...lines.map((line) => {
          const text = String(line);
          const words = text.split(' ');
          const at = highlight && name ? words.indexOf(name) : -1;
          if (at < 0) return el('li', { text });
          return el('li', { class: 'hit' }, `${words.slice(0, at).join(' ')} `, el('b', { text: name }), ` ${words.slice(at + 1).join(' ')}`);
        }))
        : el('p', { class: 'panel__note', text: 'No plan recorded' }),
      note ? el('p', { class: 'panel__note', text: note }) : null);
    return [
      panel('Query plan before', run.planBefore, false),
      panel('Query plan after', run.planAfter, true, run.indexUsedAfter ? 'The planner uses the new index.' : 'The planner does not use a new index.'),
    ];
  }

  // ---------------------------------------------------------------- timeline

  const KIND = { model: 'Model', final: 'Final report', guard: 'Guard', error: 'Error' };
  const GUARD = { evidence_gate: 'Answer rejected', evidence_check: 'Evidence check', loop_guard: 'Loop guard' };
  const TOOL_DIGEST = {
    list_tables: (r) => plural(r.tables.length, 'table'),
    describe_table: (r) => `${r.name}: ${plural(r.rows, 'row')}, ${r.indexes.length} existing index${r.indexes.length === 1 ? '' : 'es'}`,
    get_query_plan: (r) => `${r.plan.length} plan lines`,
    benchmark_query: (r) => `median ${ms(r.medianMs)} over ${plural(r.runs, 'execution')}`,
    create_index: (r) => `${r.name} on ${r.table}`,
  };

  function digest(step) {
    if (step.kind === 'tool' && step.ok !== false) {
      try { return TOOL_DIGEST[step.name](step.fullResult); } catch { return step.resultPreview || ''; }
    }
    if (step.kind === 'model') return step.thought || step.resultPreview || '';
    if (step.kind === 'final') return step.thought || step.resultPreview || '';
    if (step.kind === 'guard') return (step.resultPreview || '').replace(/^(Answer rejected|Loop guard): /, '');
    return '';
  }

  function moreDetails(step) {
    const blocks = [];
    const block = (title, text) => blocks.push(el('h4', { text: title }), el('pre', { tabindex: '0', text }));
    const args = step.args || {};
    if (typeof args.sql === 'string') block('SQL', args.sql);
    const rest = Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'sql'));
    if (Object.keys(rest).length) block('Arguments', json(rest));
    if (step.fullResult !== undefined && step.fullResult !== null) block(step.kind === 'guard' ? 'Rejected answer' : 'Result', json(step.fullResult));
    else if (step.kind === 'model' && step.thought && step.resultPreview) block('Reply', step.resultPreview);
    if (!blocks.length) return null;
    return el('details', null, el('summary', { text: step.kind === 'model' ? 'Reply' : 'Result' }), ...blocks);
  }

  function stepNode(step, cut) {
    const kind = step.kind === 'tool' || KIND[step.kind] ? step.kind : 'model';
    const cost = [];
    if (isNum(step.tokensIn)) cost.push(`${num(step.tokensIn)} in, ${num(step.tokensOut)} out`);
    if (isNum(step.durationMs)) cost.push(duration(step.durationMs));
    const more = moreDetails(step);
    return el('li', { class: `step step--${kind}${cut ? ' step--cut' : ''}${step.name === 'evidence_gate' ? ' step--rejected' : ''}` },
      el('span', { class: `mark mark--${kind}`, 'aria-hidden': 'true', text: step.index }),
      el('div', null,
        el('div', { class: 'step__line' },
          el('div', { class: 'step__what' },
            el('span', { class: 'step__name', text: kind === 'tool' ? step.name : (kind === 'guard' && GUARD[step.name]) || KIND[kind] }),
            el('span', { class: 'step__digest', text: digest(step) })),
          cost.length ? el('span', { class: 'step__cost', text: cost.join(', ') }) : null),
        step.error ? el('p', { class: 'step__error', text: step.error }) : null,
        cut || more ? el('div', { class: 'step__more' },
          cut ? el('span', { class: 'step__cut', text: cut }) : null, more) : null));
  }

  /** Tool step index to the label that says its result was missing. */
  function cutResults(run) {
    if (isLive(run)) return new Map();
    if (sawNothing(run)) return new Map(stepsOf(run).filter((s) => s.kind === 'tool').map((s) => [s.index, 'Never sent to the model']));
    const e = evidenceOf(run);
    if (!e || !run.finalReport || !['trimmed', 'pinned', 'gated'].includes(run.mode)) return new Map();
    const tools = toolsInScope(run);
    const kept = run.mode === 'pinned' ? ['get_query_plan', 'benchmark_query'].map((name) => tools.find((s) => s.name === name)) : [];
    return new Map(tools.filter((s) => !kept.includes(s)).slice(0, e.finished - e.delivered).map((s) => [s.index, 'Not in the final prompt']));
  }

  /** Steps are patched in place so open results, focus and scroll survive live updates. */
  function renderTimeline(run) {
    const steps = [...stepsOf(run)].sort((a, b) => a.index - b.index);
    if (!view.list) {
      view.list = el('ol');
      const legend = (kind, text) => el('span', null, el('i', { class: `mark mark--${kind}` }), text);
      view.sections.timeline.replaceChildren(el('section', { class: 'panel', 'aria-label': 'Steps' },
        el('div', { class: 'timeline__head' }, el('h3', { text: 'Steps' }),
          el('div', { class: 'legend', 'aria-hidden': 'true' }, legend('model', 'Model call'), legend('tool', 'Tool call'))),
        view.list));
    }
    const cuts = cutResults(run);
    for (const step of steps) {
      const cut = cuts.get(step.index) || null;
      const signature = JSON.stringify([step, cut]);
      const old = view.steps.get(step.index);
      if (old && old.signature === signature) continue;
      const node = stepNode(step, cut);
      if (old) {
        const was = old.node.querySelector('details');
        const now = node.querySelector('details');
        const hadFocus = old.node.contains(document.activeElement);
        if (was && now) now.open = was.open;
        old.node.replaceWith(node);
        if (hadFocus && now) now.querySelector('summary').focus({ preventScroll: true });
      } else {
        view.list.append(node);
      }
      view.steps.set(step.index, { signature, node });
    }
    view.sections.timeline.hidden = !steps.length;
  }

  function render() {
    renderHeader();
    renderModes();
    renderList();
    renderDetail();
  }

  // Keep the elapsed tile moving during a live run.
  setInterval(() => {
    const run = currentRun();
    if (view && run && view.runId === run.id && isLive(run)) renderStats(run);
  }, 1000);

  // ---------------------------------------------------------------- data

  async function getJson(url, options) {
    const res = await fetch(url, { cache: 'no-store', ...options });
    let body = null;
    try { body = await res.json(); } catch { /* not JSON: handled below */ }
    if (!res.ok || !body || typeof body !== 'object') {
      const error = new Error((body && typeof body.error === 'string' && body.error) || `${url} returned ${res.status}`);
      // A static host answers api/status with 404 or an HTML page.
      error.noApi = res.status === 404 || (res.ok && !body);
      throw error;
    }
    return body;
  }

  function newestFirst(runs) {
    return (Array.isArray(runs) ? runs : [])
      .filter((r) => r && typeof r.id === 'string' && MODES[r.mode])
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  /** Read the whole server state. Repeats if a stream event arrived while reading. */
  async function sync() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const epoch = state.epoch;
      const [status, active, runs] = await Promise.all([getJson('api/status'), getJson('api/active'), getJson('api/runs')]);
      if (epoch !== state.epoch) continue;
      state.status = status;
      state.live = active.active || null;
      state.runs = newestFirst(runs.runs);
      if (!status.running || state.live) state.starting = null;
      state.ready = true;
      render();
      return;
    }
  }

  async function startReplay() {
    state.replay = true;
    $('replay-notice').hidden = false;
    try {
      state.runs = newestFirst((await getJson('./runs.json')).runs);
    } catch {
      showError('Could not load the recorded runs (runs.json).');
    }
    state.ready = true;
    render();
    try {
      const video = await fetch('demo.mp4', { method: 'HEAD' });
      $('demo-link').hidden = !(video.ok && /^video\//.test(video.headers.get('content-type') || ''));
    } catch { /* the video is optional */ }
  }

  async function startRun(mode) {
    if (state.replay || isBusy()) return;
    showError('');
    state.starting = mode;
    renderModes();
    try {
      await getJson('api/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }) });
      announce(`${MODES[mode].tag} started`);
    } catch (err) {
      state.starting = null;
      showError(`Could not start ${MODES[mode].tag}: ${err.message}`);
    }
    sync().catch(() => { renderModes(); });
  }

  // ---------------------------------------------------------------- live stream

  let followed = null; // id of the last live run this page moved to

  function onEvent(name, handler) {
    return (event) => {
      let data;
      try { data = JSON.parse(event.data); } catch { console.warn(`Ignored malformed ${name} event`); return; }
      state.epoch += 1;
      handler(data || {});
      render();
    };
  }

  function connect(delay = 1000) {
    const stream = new EventSource('api/stream');
    let wait = delay;

    stream.onopen = () => {
      wait = 1000;
      ui.connection.hidden = true;
      sync().catch(() => { /* onerror reports a lost server */ });
    };
    stream.onerror = () => {
      ui.connection.textContent = 'Reconnecting';
      ui.connection.hidden = false;
      // The browser retries by itself unless the server refused the stream.
      if (stream.readyState === EventSource.CLOSED) setTimeout(() => connect(Math.min(wait * 2, 15000)), wait);
    };

    stream.addEventListener('run_started', onEvent('run_started', ({ run }) => {
      if (!run) return;
      state.live = run;
      state.starting = null;
      if (followed !== run.id) { // a reconnect replays run_started; do not move the reader again
        followed = run.id;
        select(run.id);
        announce(`${modeOf(run).tag} is running`);
      }
    }));
    stream.addEventListener('step', onEvent('step', ({ run }) => {
      if (run) state.live = run;
    }));
    stream.addEventListener('run_finished', onEvent('run_finished', ({ run, error }) => {
      state.live = null;
      state.starting = null;
      if (state.status) state.status.running = false;
      if (run) {
        state.runs = newestFirst([run, ...state.runs.filter((r) => r.id !== run.id)]);
        announce(`${modeOf(run).tag} finished: ${verdict(run).label}`);
      } else {
        showError(`The run ended without a result: ${error || 'no reason given'}`);
      }
    }));
  }

  // ---------------------------------------------------------------- start

  buildModes();
  $('error-dismiss').addEventListener('click', () => showError(''));
  window.addEventListener('hashchange', () => {
    const id = new URLSearchParams(location.hash.slice(1)).get('run');
    if (id && state.ready) { state.selected = id; renderList(); renderDetail(); }
  });
  // Runs started from the command line only change the file, so re-read it when the tab is shown again.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.ready && !state.replay) sync().catch(() => {});
  });

  async function start(wait = 1000) {
    try {
      await getJson('api/status'); // decides between the live API and the static replay
      await sync();
      showError('');
      connect();
    } catch (err) {
      if (err.noApi) { await startReplay(); return; }
      showError('Cannot reach the IndexWitness server. Retrying.');
      setTimeout(() => start(Math.min(wait * 2, 15000)), wait);
    }
  }
  start();
})();
