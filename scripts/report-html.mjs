import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertValidRunId,
  buildCombinedReport,
  defaultOutputPath,
  stripInternalFields,
} from './shift-report.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch]);
const safeId = value => `run-${String(value ?? 'unknown').replace(/[^a-zA-Z0-9._-]/g, '-')}`;
const safeHref = url => typeof url === 'string' && /^https:\/\//i.test(url) ? url : '';
const fixed = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : '—';
const integer = value => Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '—';
const reduction = (before, after) => Number.isFinite(before) && before > 0 && Number.isFinite(after)
  ? (1 - after / before) * 100 : 0;

function statusClass(status, prUrl) {
  if (status === 'PUBLISHED' && prUrl) return 'ok';
  if (status === 'LOCAL_ONLY') return 'local';
  if (status === 'STABLE') return 'stable';
  return 'warn';
}

function methodClass(method) {
  const m = String(method ?? 'GET').toUpperCase();
  if (m === 'POST') return 'post';
  if (m === 'PUT' || m === 'PATCH') return 'put';
  if (m === 'DELETE') return 'del';
  return 'get';
}

function formatWindow(win) {
  if (!win?.start) return '';
  const startDay = win.start.slice(0, 10);
  const startTime = win.start.slice(11, 16);
  if (!win.end) return `${startDay} ${startTime} UTC`;
  const endDay = win.end.slice(0, 10);
  const endTime = win.end.slice(11, 16);
  return startDay === endDay
    ? `${startDay} · ${startTime}–${endTime} UTC`
    : `${startDay} ${startTime} → ${endDay} ${endTime} UTC`;
}

function renderIcon(icon) {
  return icon
    ? `<img class="icon" alt="Sponge Crew" src="data:image/png;base64,${icon}">`
    : '<div class="icon icon-fallback">🧽</div>';
}

const bar = (label, before, after, unit, format) => {
  const max = Math.max(before || 0, after || 0, 1e-9);
  const w = value => Math.max(2, Math.min(100, (Math.max(value || 0, 0) / max) * 100));
  return `<div class="compare-row">
    <div class="compare-label">${escapeHtml(label)}</div>
    <div class="bars">
      <div class="bar-line"><span class="tag">Before</span><div class="track"><i class="before" style="width:${w(before).toFixed(1)}%"></i></div><b>${format(before)}${unit}</b></div>
      <div class="bar-line"><span class="tag">After</span><div class="track"><i class="after" style="width:${w(after).toFixed(1)}%"></i></div><b>${format(after)}${unit}</b></div>
    </div>
  </div>`;
};

const BASE_CSS = `:root { color-scheme: light; --ink:#18202c; --muted:#5b6675; --line:#e5eaf1; --bg:#f5f7fb; --card:#fff;
    --before:#e8915b; --after:#1f9d76; --accent:#3b5bdb; --soft:#eef2ff; --ok-bg:#dff7ee; --ok-fg:#0d6b50;
    --local-bg:#e7ecff; --local-fg:#2f4bb8; --warn-bg:#fff0e0; --warn-fg:#9a4b0b; --muted-bg:#f0f3f8 }
  * { box-sizing:border-box }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.6 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
    padding:32px 18px 64px }
  main { max-width:1040px; margin:0 auto }
  header { display:flex; align-items:center; gap:16px; flex-wrap:wrap; margin-bottom:24px }
  .icon { width:54px; height:54px; border-radius:14px; box-shadow:0 6px 20px rgba(24,32,44,.12); flex-shrink:0 }
  .icon-fallback { display:grid; place-items:center; font-size:30px; background:#fff }
  h1 { font-size:28px; letter-spacing:-.02em; margin:0; line-height:1.2 }
  .sub { color:var(--muted); font-size:14px; margin-top:3px }
  .badge { display:inline-block; padding:5px 11px; border-radius:999px; font-weight:700; font-size:11px;
    letter-spacing:.06em; text-transform:uppercase; white-space:nowrap }
  header .badge { margin-left:auto; padding:7px 14px; font-size:12px }
  .badge.ok, .badge.stable { background:var(--ok-bg); color:var(--ok-fg) }
  .badge.local { background:var(--local-bg); color:var(--local-fg) }
  .badge.warn { background:var(--warn-bg); color:var(--warn-fg) }
  .badge.idle { background:var(--muted-bg); color:var(--muted) }
  .method { display:inline-block; font:700 10.5px/1 ui-monospace,SFMono-Regular,Menlo,monospace; padding:3px 6px;
    border-radius:5px; margin-right:6px; letter-spacing:.04em; vertical-align:middle }
  .method.get { background:#e7f5ff; color:#1864ab }
  .method.post { background:#fff3bf; color:#9c5700 }
  .method.put { background:#f3e8ff; color:#6b21a8 }
  .method.del { background:#ffe3e3; color:#c92a2a }
  section { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:22px 24px;
    margin-bottom:18px; box-shadow:0 2px 12px rgba(24,32,44,.04) }
  h2 { font-size:12.5px; text-transform:uppercase; letter-spacing:.1em; color:var(--muted); margin:0 0 16px }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(195px,1fr)); gap:14px }
  .kpi { border:1px solid var(--line); border-radius:12px; padding:16px 18px; background:linear-gradient(180deg,#fff,#fafbfd) }
  .kpi .label { font-size:11.5px; color:var(--muted); text-transform:uppercase; letter-spacing:.06em }
  .kpi .value { font-size:27px; font-weight:750; letter-spacing:-.02em; margin:6px 0 2px; line-height:1.15 }
  .kpi .delta { font-size:13px; font-weight:650; color:var(--after) }
  .kpi .delta.neutral { color:var(--muted) }
  .kpi .delta.bad { color:#c92a2a }
  .kpi small { display:block; color:var(--muted); font-size:12px; margin-top:4px; word-break:break-word }
  .compare-row { display:grid; grid-template-columns:140px 1fr; gap:16px; align-items:center; padding:10px 0 }
  .compare-row + .compare-row { border-top:1px solid var(--line) }
  .compare-label { font-weight:650; font-size:13px }
  .bar-line { display:grid; grid-template-columns:54px 1fr 92px; gap:10px; align-items:center; margin:4px 0 }
  .tag { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.05em }
  .track { height:12px; border-radius:999px; background:#f0f3f8; overflow:hidden }
  .track i { display:block; height:100%; border-radius:999px }
  .track i.before { background:linear-gradient(90deg,#f3b387,var(--before)) }
  .track i.after { background:linear-gradient(90deg,#58cfa6,var(--after)) }
  .bar-line b { text-align:right; font-variant-numeric:tabular-nums; font-size:13px }
  .meta { display:grid; grid-template-columns:repeat(auto-fit,minmax(180px,1fr)); gap:12px 20px; margin:0 }
  .meta dt { font-size:11px; color:var(--muted); text-transform:uppercase; letter-spacing:.06em }
  .meta dd { margin:2px 0 0; font-weight:600; font-variant-numeric:tabular-nums; word-break:break-word }
  code { font:12.5px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace; background:var(--soft);
    color:#2f4bb8; padding:2px 6px; border-radius:6px }
  .table-wrap { overflow-x:auto }
  table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums }
  th { text-align:left; font-size:11px; text-transform:uppercase; letter-spacing:.06em; color:var(--muted);
    border-bottom:1px solid var(--line); padding:8px 8px; white-space:nowrap }
  td { padding:10px 8px; border-bottom:1px solid var(--line); font-size:13.5px; vertical-align:middle }
  tr:last-child td { border-bottom:0 }
  td.num, th.num { text-align:right; white-space:nowrap }
  .share { width:120px }
  .share i { display:block; height:7px; border-radius:999px; background:var(--accent); opacity:.75 }
  .delta-pill { display:inline-block; font-size:12px; font-weight:700; color:var(--after); margin-left:6px }
  .delta-pill.muted { color:var(--muted) }
  .mini-bar { width:92px; height:6px; border-radius:999px; background:#f0f3f8; overflow:hidden; margin-top:4px; margin-left:auto }
  .mini-bar i { display:block; height:100%; border-radius:999px; background:linear-gradient(90deg,#58cfa6,var(--after)) }
  .route-link { color:var(--ink); text-decoration:none; font-weight:650 }
  .route-link:hover { color:var(--accent); text-decoration:underline }
  .route-sub { display:block; color:var(--muted); font-size:11.5px; margin-top:2px }
  .explain { font-size:14.5px; color:#283342; margin:0; white-space:pre-line }
  .files { display:flex; flex-wrap:wrap; gap:8px; margin:12px 0 0; padding:0; list-style:none }
  .inventory { display:grid; grid-template-columns:repeat(auto-fill,minmax(265px,1fr)); gap:10px }
  .inv-item { display:flex; align-items:center; justify-content:space-between; gap:10px;
    border:1px solid var(--line); border-radius:10px; padding:10px 12px; background:#fafbfd }
  .inv-item.tested { background:#fff; border-color:#cfd9ec }
  .inv-path { min-width:0; font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; overflow:hidden;
    text-overflow:ellipsis; white-space:nowrap }
  .inv-item small { display:block; color:var(--muted); font:11px/1.3 system-ui,sans-serif; margin-top:2px }
  .events { list-style:none; margin:0; padding:0; display:grid; gap:8px }
  .events li { display:flex; flex-wrap:wrap; align-items:center; gap:8px 12px; font-size:13.5px;
    padding:9px 12px; border-radius:10px; background:#fafbfd; border:1px solid var(--line) }
  .events .when { font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace; color:var(--muted) }
  .callout-warn { background:var(--warn-bg); border-color:#f2d2af; color:#7a3c08; font-size:13.5px }
  details.run-card { background:var(--card); border:1px solid var(--line); border-radius:16px;
    margin-bottom:14px; box-shadow:0 2px 12px rgba(24,32,44,.04); overflow:hidden }
  details.run-card > summary { list-style:none; cursor:pointer; display:flex; align-items:center; gap:12px;
    flex-wrap:wrap; padding:16px 22px; user-select:none }
  details.run-card > summary::-webkit-details-marker { display:none }
  details.run-card > summary:hover { background:#fafbfd }
  .sum-route { font-weight:700; font-size:15px }
  .sum-stats { margin-left:auto; display:flex; align-items:center; gap:14px; font-size:13px; color:var(--muted);
    font-variant-numeric:tabular-nums; flex-wrap:wrap }
  .sum-stats b { color:var(--ink) }
  .chevron { width:9px; height:9px; border-right:2px solid var(--muted); border-bottom:2px solid var(--muted);
    transform:rotate(-45deg); transition:transform .15s ease; flex-shrink:0 }
  details[open] > summary .chevron { transform:rotate(45deg) }
  .run-card-body { padding:4px 22px 22px; border-top:1px solid var(--line); background:#f8fafd }
  .run-card-body > section { box-shadow:none; margin:16px 0 0; padding:18px 20px }
  a { color:var(--accent); font-weight:650 }
  .foot { color:var(--muted); font-size:12px; margin-top:24px; text-align:center }
  @media (max-width:680px) {
    .compare-row { grid-template-columns:1fr; gap:6px }
    header .badge { margin-left:0 }
    .sum-stats { margin-left:0; width:100% }
  }`;

function pageShell(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  ${BASE_CSS}
</style>
</head>
<body>
<main>
${body}
</main>
</body>
</html>
`;
}

function extractMetrics(report) {
  const path = typeof report.route === 'string' ? report.route : report.route?.path ?? '(no route)';
  const method = report.route?.method ?? 'GET';
  const attempt = report.attempts?.at(-1);
  const base = attempt?.comparison?.base ?? report.before ?? {};
  const candidate = attempt?.comparison?.candidate ?? base;
  const otherBase = attempt?.other?.base ?? {};
  const otherCandidate = attempt?.other?.candidate ?? otherBase;
  const control = attempt?.control ?? 'control route';
  const p95Drop = reduction(base.p95, candidate.p95);
  const sqlDrop = reduction(base.queriesPerRequest, candidate.queriesPerRequest);
  const speedup = base.requestsPerSecond > 0 && Number.isFinite(candidate.requestsPerSecond)
    ? candidate.requestsPerSecond / base.requestsPerSecond : null;
  const noRegression = attempt ? !attempt.other?.regression : true;
  const prUrl = safeHref(report.delivery?.pr?.url);
  const status = report.status ?? 'UNKNOWN';
  const published = status === 'PUBLISHED' && Boolean(prUrl);
  return {
    path, method, title: `${method} ${path}`, attempt, base, candidate,
    otherBase, otherCandidate, control, p95Drop, sqlDrop, speedup, noRegression,
    prUrl, status, published, badge: statusClass(status, prUrl),
    statements: report.statements ?? [],
    explanation: (attempt?.explanation ?? '').trim(),
    files: report.delivery?.intent?.paths ?? [],
  };
}

function renderReportSections(report) {
  const m = extractMetrics(report);
  const maxCalls = Math.max(1, ...m.statements.map(s => s.calls ?? 0));
  return `<section>
    <h2>Headline results</h2>
    <div class="kpis">
      <div class="kpi"><div class="label">p95 latency</div>
        <div class="value">${fixed(m.candidate.p95)} <small style="display:inline;font-size:14px">ms</small></div>
        <div class="delta ${m.p95Drop > 0 ? '' : 'neutral'}">${m.p95Drop >= 0 ? '−' : '+'}${fixed(Math.abs(m.p95Drop), 1)}% vs ${fixed(m.base.p95)} ms</div>
        <small>noise ±${fixed((m.candidate.noise ?? 0) * 100, 0)}%</small></div>
      <div class="kpi"><div class="label">SQL calls / request</div>
        <div class="value">${integer(m.candidate.queriesPerRequest)}</div>
        <div class="delta ${m.sqlDrop > 0 ? '' : 'neutral'}">${m.sqlDrop >= 0 ? '−' : '+'}${fixed(Math.abs(m.sqlDrop), 1)}% vs ${integer(m.base.queriesPerRequest)}</div>
        <small>measured at db.query</small></div>
      <div class="kpi"><div class="label">Throughput</div>
        <div class="value">${fixed(m.candidate.requestsPerSecond, 1)} <small style="display:inline;font-size:14px">req/s</small></div>
        <div class="delta ${m.speedup && m.speedup > 1 ? '' : 'neutral'}">${m.speedup !== null ? `${fixed(m.speedup, 1)}× vs ${fixed(m.base.requestsPerSecond, 1)} req/s` : '—'}</div>
        <small>${escapeHtml(String(report.vus ?? '—'))} VUs · ${escapeHtml(String(report.seconds ?? '—'))} s/segment</small></div>
      <div class="kpi"><div class="label">Control route</div>
        <div class="value">${fixed(m.otherCandidate.p95, 2)} <small style="display:inline;font-size:14px">ms</small></div>
        <div class="delta ${m.noRegression ? '' : 'bad'}">${m.noRegression ? 'No regression' : 'Regression detected'}</div>
        <small>${escapeHtml(m.control)} · ${fixed(m.otherBase.p95, 2)} ms before</small></div>
    </div>
  </section>

  <section>
    <h2>Before / after</h2>
    ${bar('p95 latency (ms)', m.base.p95, m.candidate.p95, ' ms', v => fixed(v))}
    ${bar('SQL calls / request', m.base.queriesPerRequest, m.candidate.queriesPerRequest, '', integer)}
    ${bar('Throughput (req/s)', m.base.requestsPerSecond, m.candidate.requestsPerSecond, '', v => fixed(v, 1))}
    ${bar(`Control: ${m.control} (ms)`, m.otherBase.p95, m.otherCandidate.p95, ' ms', v => fixed(v, 2))}
  </section>

  ${m.statements.length ? `<section>
    <h2>Baseline SQL statements</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Statement fingerprint</th><th class="num">Calls</th><th class="num">Total ms</th><th class="num">Max ms</th><th class="share">Share</th></tr></thead>
      <tbody>${m.statements.map(s => `<tr>
        <td><code>${escapeHtml(s.fingerprint)}</code></td>
        <td class="num">${integer(s.calls)}</td>
        <td class="num">${fixed(s.totalMs, 1)}</td>
        <td class="num">${fixed(s.maxMs, 2)}</td>
        <td class="share"><i style="width:${Math.max(2, ((s.calls ?? 0) / maxCalls) * 100).toFixed(1)}%"></i></td>
      </tr>`).join('')}</tbody>
    </table></div>
  </section>` : ''}

  ${m.explanation ? `<section><h2>What the fixer changed</h2><p class="explain">${escapeHtml(m.explanation)}</p></section>` : ''}

  <section>
    <h2>Run details</h2>
    <dl class="meta">
      <div><dt>Run ID</dt><dd>${escapeHtml(report.id ?? '(auto)')}</dd></div>
      <div><dt>Pinned app SHA</dt><dd><code>${escapeHtml(report.sha ?? '—')}</code></dd></div>
      <div><dt>Segments</dt><dd>${escapeHtml(String(report.baselineSegments ?? '—'))} baseline · ${escapeHtml(String(report.verificationSegments ?? '—'))} verification</dd></div>
      <div><dt>Seed</dt><dd>${escapeHtml(report.seed ?? '—')}</dd></div>
      <div><dt>Methodology</dt><dd>${escapeHtml(report.methodology ?? '—')}</dd></div>
      ${m.published ? `<div><dt>Draft PR</dt><dd><a href="${escapeHtml(m.prUrl)}">${escapeHtml(m.prUrl)}</a></dd></div>
      <div><dt>Branch</dt><dd><code>${escapeHtml(report.delivery?.intent?.branch)}</code></dd></div>
      <div><dt>Approval key</dt><dd><code>${escapeHtml(report.delivery?.approval)}</code></dd></div>` : ''}
    </dl>
    ${m.files.length ? `<ul class="files">${m.files.map(f => `<li><code>${escapeHtml(f)}</code></li>`).join('')}</ul>` : ''}
  </section>`;
}

export function renderReport(report, { icon } = {}) {
  const m = extractMetrics(report);
  const body = `  <header>
    ${renderIcon(icon)}
    <div>
      <h1>Morning Report</h1>
      <div class="sub">Sponge Crew · <code>${escapeHtml(m.title)}</code></div>
    </div>
    <span class="badge ${m.badge}">${escapeHtml(m.status)}</span>
  </header>

  ${renderReportSections(report)}

  <div class="foot">Generated from <code>${escapeHtml(report.id ?? '')}/morning.json</code> · <code>npm run report:html</code></div>`;
  return pageShell(`Sponge Crew — Morning Report · ${m.title}`, body);
}

export function renderCombinedReport(combined, { icon } = {}) {
  const runs = Array.isArray(combined.runs) ? combined.runs : [];
  const inventory = Array.isArray(combined.inventory) ? combined.inventory : [];
  const recoveryEvents = Array.isArray(combined.recoveryEvents) ? combined.recoveryEvents : [];
  const missingRuns = Array.isArray(combined.missingRuns) ? combined.missingRuns : [];
  const counts = combined.counts ?? {};
  const highlights = combined.highlights ?? {};
  const windowLabel = formatWindow(combined.window);
  const shortSha = combined.sha ? String(combined.sha).slice(0, 12) : '';
  const pillParts = [];
  if (counts.published) pillParts.push(`${counts.published} published`);
  if (counts.localOnly) pillParts.push(`${counts.localOnly} local-only`);
  if (counts.stable) pillParts.push(`${counts.stable} stable`);
  if (counts.needsHuman) pillParts.push(`${counts.needsHuman} needs review`);
  if (!pillParts.length) pillParts.push(`${runs.length} runs`);
  const summaryBadgeClass = counts.published > 0 ? 'ok' : counts.needsHuman > 0 ? 'warn' : 'local';
  const testedLabel = inventory.length ? `${counts.testedRoutes ?? runs.length} / ${inventory.length}` : String(runs.length);
  const bestPct = Number.isFinite(highlights.bestP95Reduction)
    ? `${highlights.bestP95Reduction >= 0 ? '−' : '+'}${fixed(Math.abs(highlights.bestP95Reduction * 100), 1)}%`
    : '—';
  const firstPr = safeHref(highlights.prs?.[0]);

  const rowsHtml = runs.map(report => {
    const m = extractMetrics(report);
    const id = report.id ?? '(auto)';
    const anchor = safeId(id);
    const barWidth = Math.max(0, Math.min(100, m.p95Drop));
    return `<tr>
      <td>
        <a class="route-link" href="#${escapeHtml(anchor)}"><span class="method ${methodClass(m.method)}">${escapeHtml(m.method)}</span>${escapeHtml(m.path)}</a>
        <span class="route-sub"><code>${escapeHtml(id)}</code></span>
      </td>
      <td><span class="badge ${m.badge}">${escapeHtml(m.status)}</span></td>
      <td class="num">
        <span>${fixed(m.base.p95)} → <b>${fixed(m.candidate.p95)} ms</b></span>
        <span class="delta-pill ${m.p95Drop > 0 ? '' : 'muted'}">${m.p95Drop >= 0 ? '−' : '+'}${fixed(Math.abs(m.p95Drop), 1)}%</span>
        <div class="mini-bar"><i style="width:${barWidth.toFixed(1)}%"></i></div>
      </td>
      <td class="num">${integer(m.base.queriesPerRequest)} → <b>${integer(m.candidate.queriesPerRequest)}</b></td>
      <td class="num">${fixed(m.base.requestsPerSecond, 1)} → <b>${fixed(m.candidate.requestsPerSecond, 1)}</b></td>
      <td>${m.noRegression ? '<span style="color:var(--ok-fg);font-weight:650">clean</span>' : '<span style="color:#c92a2a;font-weight:650">regressed</span>'}</td>
      <td>${m.published ? `<a href="${escapeHtml(m.prUrl)}">PR ↗</a>` : '<span style="color:var(--muted)">local only</span>'}</td>
    </tr>`;
  }).join('');

  const inventoryHtml = inventory.length ? `<section>
    <h2>Discovered route inventory (${counts.testedRoutes ?? runs.length} of ${inventory.length} tested)</h2>
    <div class="inventory">
      ${inventory.map(item => {
        const tested = Boolean(item.tested);
        const isControl = !tested && Boolean(item.control);
        const anchor = item.runId ? `#${escapeHtml(safeId(item.runId))}` : '';
        const bClass = tested ? statusClass(item.status, item.status === 'PUBLISHED' ? 'https://' : '') : isControl ? 'local' : 'idle';
        const label = tested ? (item.status ?? 'TESTED') : isControl ? 'control' : 'not targeted';
        return `<div class="inv-item ${tested ? 'tested' : ''}">
          <div style="min-width:0">
            <div class="inv-path" title="${escapeHtml(`${item.method} ${item.path}`)}"><span class="method ${methodClass(item.method)}">${escapeHtml(item.method)}</span>${escapeHtml(item.path)}</div>
            ${item.fixture ? `<small>fixture: <code>${escapeHtml(item.fixture)}</code></small>` : ''}
          </div>
          ${tested && anchor
            ? `<a href="${anchor}" style="text-decoration:none"><span class="badge ${bClass}">${escapeHtml(label)}</span></a>`
            : `<span class="badge idle">${escapeHtml(label)}</span>`}
        </div>`;
      }).join('')}
    </div>
  </section>` : '';

  const recoveryHtml = recoveryEvents.length ? `<section>
    <h2>Crash recovery &amp; resume events</h2>
    <ul class="events">
      ${recoveryEvents.map(ev => `<li>
        <span class="badge warn">${escapeHtml(ev.type)}</span>
        <code>${escapeHtml(ev.runId)}</code>
        ${ev.step ? `<span>during <code>${escapeHtml(ev.step)}</code></span>` : ''}
        ${ev.checkpoint ? `<span>→ resumed from <code>${escapeHtml(ev.checkpoint)}</code></span>` : ''}
        ${ev.at ? `<span class="when">${escapeHtml(ev.at)}</span>` : ''}
      </li>`).join('')}
    </ul>
  </section>` : '';

  const missingHtml = missingRuns.length ? `<section class="callout-warn">
    <strong>Missing reports:</strong> ${missingRuns.map(r => `<code>${escapeHtml(r.id)}</code> (${escapeHtml(r.reason)})`).join(', ')}
  </section>` : '';

  const detailCards = runs.map(report => {
    const m = extractMetrics(report);
    const id = report.id ?? '(auto)';
    const anchor = safeId(id);
    return `<details class="run-card" id="${escapeHtml(anchor)}"${m.published ? ' open' : ''}>
      <summary>
        <span class="chevron" aria-hidden="true"></span>
        <span class="sum-route"><span class="method ${methodClass(m.method)}">${escapeHtml(m.method)}</span>${escapeHtml(m.path)}</span>
        <code>${escapeHtml(id)}</code>
        <span class="sum-stats">
          <span>p95 <b>${fixed(m.base.p95)} → ${fixed(m.candidate.p95)} ms</b> (${m.p95Drop >= 0 ? '−' : '+'}${fixed(Math.abs(m.p95Drop), 1)}%)</span>
          <span>SQL <b>${integer(m.base.queriesPerRequest)} → ${integer(m.candidate.queriesPerRequest)}</b></span>
          <span class="badge ${m.badge}">${escapeHtml(m.status)}</span>
        </span>
      </summary>
      <div class="run-card-body">
        ${renderReportSections(report)}
      </div>
    </details>`;
  }).join('\n');

  const body = `  <header>
    ${renderIcon(icon)}
    <div>
      <h1>Night Shift Report</h1>
      <div class="sub">Sponge Crew${windowLabel ? ` · ${escapeHtml(windowLabel)}` : ''}${shortSha ? ` · <code>${escapeHtml(shortSha)}</code>` : ''}</div>
    </div>
    <span class="badge ${summaryBadgeClass}">${escapeHtml(pillParts.join(' · '))}</span>
  </header>

  <section>
    <h2>Shift summary</h2>
    <div class="kpis">
      <div class="kpi"><div class="label">Routes tested</div>
        <div class="value">${escapeHtml(testedLabel)}</div>
        <div class="delta neutral">${integer(runs.length)} completed ${runs.length === 1 ? 'run' : 'runs'}</div>
        <small>${inventory.length ? 'from Tirion route inventory' : 'from shift log'}</small></div>
      <div class="kpi"><div class="label">Draft PRs opened</div>
        <div class="value">${integer(counts.published ?? 0)}</div>
        <div class="delta ${counts.published > 0 ? '' : 'neutral'}">${firstPr ? `<a href="${escapeHtml(firstPr)}">View latest PR ↗</a>` : 'none this shift'}</div>
        <small>${integer(counts.localOnly ?? 0)} kept local (within noise)</small></div>
      <div class="kpi"><div class="label">Best p95 drop</div>
        <div class="value">${escapeHtml(bestPct)}</div>
        <div class="delta ${highlights.bestRunId ? '' : 'neutral'}">${highlights.bestRunId ? `<a href="#${escapeHtml(safeId(highlights.bestRunId))}">${escapeHtml(highlights.bestRunId)}</a>` : '—'}</div>
        <small>${escapeHtml(highlights.bestRoute ?? '—')}</small></div>
      <div class="kpi"><div class="label">SQL calls / req saved</div>
        <div class="value">−${integer(highlights.totalSqlSavedPerReq ?? 0)}</div>
        <div class="delta neutral">across ${integer(runs.length)} tested ${runs.length === 1 ? 'route' : 'routes'}</div>
        <small>measured at db.query</small></div>
    </div>
  </section>

  <section id="routes">
    <h2>All tested routes</h2>
    <div class="table-wrap"><table>
      <thead><tr><th>Route</th><th>Status</th><th class="num">p95 latency</th><th class="num">SQL / req</th><th class="num">req / s</th><th>Control</th><th>Delivery</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table></div>
  </section>

  ${inventoryHtml}
  ${recoveryHtml}
  ${missingHtml}

  <h2 style="margin:26px 4px 12px;font-size:12.5px;text-transform:uppercase;letter-spacing:.1em;color:var(--muted)">Per-route details</h2>
  ${detailCards}

  <div class="foot">Generated from <code>${escapeHtml(combined.sourceLog ?? 'shift log')}</code> · <code>npm run report:html</code></div>`;
  return pageShell(`Sponge Crew — Night Shift Report (${runs.length} routes)`, body);
}

async function main() {
  const args = process.argv.slice(2);
  const toStdout = args.includes('--stdout');
  const logIndex = args.indexOf('--log');
  const logPath = logIndex >= 0 ? args[logIndex + 1] : undefined;
  if (logIndex >= 0 && !logPath) throw new Error('--log requires a file path');

  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--log') {
      i += 1;
      continue;
    }
    if (args[i].startsWith('--')) continue;
    positionals.push(args[i]);
  }
  const given = positionals[0] || (!logPath ? process.env.CREW_RUN_ID : '');
  const icon = await readFile(join(root, 'sponge.png')).then(b => b.toString('base64')).catch(() => '');

  if (given) {
    assertValidRunId(given);
    const runs = resolve(process.env.CREW_RUNS_DIR ?? 'runs', 'live');
    const reportPath = join(runs, given, 'morning.json');
    const report = JSON.parse(await readFile(reportPath, 'utf8'));
    const html = renderReport(report, { icon });
    if (toStdout) process.stdout.write(html);
    else {
      const out = reportPath.slice(0, -'morning.json'.length) + 'morning.html';
      await writeFile(out, html, 'utf8');
      console.log(out);
    }
    return;
  }

  const combined = await buildCombinedReport({ logPath });
  const html = renderCombinedReport(combined, { icon });
  if (toStdout) {
    process.stdout.write(html);
    return;
  }
  const outJson = defaultOutputPath(combined, 'morning.json');
  const outHtml = defaultOutputPath(combined, 'morning.html');
  if (outJson) {
    await writeFile(outJson, JSON.stringify(stripInternalFields(combined), null, 2) + '\n', 'utf8');
  }
  await writeFile(outHtml ?? join(dirname(logPath ?? ''), 'morning.html'), html, 'utf8');
  console.log(outHtml);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
