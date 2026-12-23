import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RUN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export function assertValidRunId(id) {
  if (typeof id !== 'string' || !RUN_ID_PATTERN.test(id)) {
    throw new Error(`Invalid run ID: ${String(id)}`);
  }
  return id;
}

export async function findLatestLog(runsRoot) {
  let latest = '';
  let mtime = 0;
  for (const entry of await readdir(runsRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    for (const file of await readdir(join(runsRoot, entry.name)).catch(() => [])) {
      if (!file.endsWith('.log')) continue;
      const candidate = join(runsRoot, entry.name, file);
      const info = await stat(candidate).catch(() => null);
      if (info?.isFile() && info.mtimeMs > mtime) {
        mtime = info.mtimeMs;
        latest = candidate;
      }
    }
  }
  return latest;
}

export function parseShiftLog(text) {
  const runIds = [];
  const seen = new Set();
  const recoveryEvents = [];
  let start = null;
  let end = null;
  let currentRunId = null;

  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let at = null;
    let body = line;
    const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\s+(.*)$/);
    if (tsMatch) {
      at = tsMatch[1];
      body = tsMatch[2];
      if (!start) start = at;
      end = at;
    }

    const runMatch = body.match(/^crew:\s+Run ID:\s+(\S+)/);
    if (runMatch) {
      const id = assertValidRunId(runMatch[1]);
      currentRunId = id;
      if (!seen.has(id)) {
        seen.add(id);
        runIds.push(id);
      }
      continue;
    }

    const sigMatch = body.match(/^crew:\s+received\s+(SIGINT|SIGTERM);/);
    if (sigMatch && currentRunId) {
      recoveryEvents.push({ runId: currentRunId, type: sigMatch[1], at, checkpoint: null });
      continue;
    }

    const killMatch = body.match(/^crew:\s+(SIGKILL)\s+sent to\s+(\S+)\s+during\s+(\S+?);/);
    if (killMatch) {
      const id = assertValidRunId(killMatch[2]);
      recoveryEvents.push({ runId: id, type: killMatch[1], step: killMatch[3], at, checkpoint: null });
      continue;
    }

    const resumeMatch = body.match(/^crew:\s+resumed\s+(\S+)\s+from checkpoint\s+(\S+)/);
    if (resumeMatch) {
      const id = assertValidRunId(resumeMatch[1]);
      const checkpoint = resumeMatch[2];
      const open = [...recoveryEvents].reverse().find(ev => ev.runId === id && !ev.checkpoint);
      if (open) {
        open.checkpoint = checkpoint;
        open.resumedAt = at;
      } else {
        recoveryEvents.push({ runId: id, type: 'RESUME', at, checkpoint, resumedAt: at });
      }
    }
  }

  return { runIds, window: { start, end }, recoveryEvents };
}

function routeKey(route) {
  if (!route) return '';
  if (typeof route === 'string') return `GET ${route}`;
  return route.id || `${route.method ?? 'GET'} ${route.path ?? ''}`;
}

function routeLabel(route) {
  if (!route) return '(no route)';
  if (typeof route === 'string') return route;
  return `${route.method ?? 'GET'} ${route.path ?? '(no route)'}`;
}

function displaySourceLog(logPath) {
  if (!logPath) return null;
  const rel = relative(process.cwd(), logPath);
  return rel && !rel.startsWith('..') ? rel.replace(/\\/g, '/') : logPath;
}

export async function buildCombinedReport({
  runsRoot = resolve(process.env.CREW_RUNS_DIR ?? 'runs'),
  logPath,
  runIds,
  now = new Date(),
} = {}) {
  const resolvedRoot = resolve(runsRoot);
  let resolvedLog = logPath ? resolve(logPath) : '';
  if (!resolvedLog && !runIds) {
    resolvedLog = await findLatestLog(resolvedRoot);
  }

  let parsed = { runIds: [], window: { start: null, end: null }, recoveryEvents: [] };
  if (resolvedLog) {
    const logText = await readFile(resolvedLog, 'utf8');
    parsed = parseShiftLog(logText);
  }

  const targetIds = (runIds ? runIds.map(assertValidRunId) : parsed.runIds);
  if (!targetIds.length) {
    throw new Error(resolvedLog
      ? `No Run ID entries found in ${resolvedLog}`
      : 'No matching log. Run npm start first.');
  }

  const liveRoot = join(resolvedRoot, 'live');
  const reports = [];
  const missingRuns = [];
  const inventoryMap = new Map();
  const matchedByRouteId = new Map();
  const matchedByMethodPath = new Map();
  const controlPaths = new Set();

  for (const id of targetIds) {
    const dir = join(liveRoot, id);
    const reportText = await readFile(join(dir, 'morning.json'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });

    if (reportText === null) {
      missingRuns.push({ id, reason: 'missing morning.json' });
      continue;
    }

    const report = JSON.parse(reportText);
    reports.push(report);

    const route = report.route;
    const matchInfo = { runId: report.id ?? id, status: report.status ?? 'UNKNOWN' };
    if (route && typeof route === 'object') {
      if (route.id) matchedByRouteId.set(route.id, matchInfo);
      if (route.path) matchedByMethodPath.set(`${route.method ?? 'GET'} ${route.path}`, matchInfo);
    } else if (typeof route === 'string') {
      matchedByMethodPath.set(`GET ${route}`, matchInfo);
    }
    const controlPath = report.attempts?.at(-1)?.control;
    if (typeof controlPath === 'string' && controlPath) controlPaths.add(controlPath);

    const exploreText = await readFile(join(dir, '.step-explore.json'), 'utf8').catch(() => null);
    if (exploreText) {
      try {
        const explore = JSON.parse(exploreText);
        if (Array.isArray(explore?.result)) {
          for (const item of explore.result) {
            const key = routeKey(item);
            if (!key || inventoryMap.has(key)) continue;
            inventoryMap.set(key, {
              id: item.id ?? null,
              method: item.method ?? 'GET',
              path: item.path ?? '(no route)',
              source: item.source ?? null,
              fixture: item.fixture ?? null,
            });
          }
        }
      } catch {
        // Ignore malformed optional explore checkpoint
      }
    }
  }

  const inventory = [...inventoryMap.values()].map(item => {
    const hit = (item.id && matchedByRouteId.get(item.id))
      || matchedByMethodPath.get(`${item.method} ${item.path}`)
      || null;
    return {
      ...item,
      tested: Boolean(hit),
      control: item.method === 'GET' && controlPaths.has(item.path),
      runId: hit?.runId ?? null,
      status: hit?.status ?? null,
    };
  });

  const counts = {
    runs: reports.length,
    published: 0,
    localOnly: 0,
    stable: 0,
    needsHuman: 0,
    other: 0,
    missing: missingRuns.length,
    discoveredRoutes: inventory.length,
    testedRoutes: inventory.length ? inventory.filter(r => r.tested).length : reports.length,
  };

  let bestRunId = null;
  let bestRoute = null;
  let bestP95Reduction = null;
  let totalSqlSavedPerReq = 0;
  const prs = [];
  const shas = [];

  for (const report of reports) {
    const status = report.status ?? 'UNKNOWN';
    if (status === 'PUBLISHED') counts.published += 1;
    else if (status === 'LOCAL_ONLY') counts.localOnly += 1;
    else if (status === 'STABLE') counts.stable += 1;
    else if (status === 'NEEDS_HUMAN') counts.needsHuman += 1;
    else counts.other += 1;

    if (report.sha && !shas.includes(report.sha)) shas.push(report.sha);

    const prUrl = report.delivery?.pr?.url;
    if (status === 'PUBLISHED' && prUrl) prs.push(prUrl);

    const attempt = report.attempts?.at(-1);
    const base = attempt?.comparison?.base ?? report.before;
    const candidate = attempt?.comparison?.candidate;
    if (base && candidate) {
      if (Number.isFinite(base.p95) && base.p95 > 0 && Number.isFinite(candidate.p95)) {
        const drop = 1 - candidate.p95 / base.p95;
        if (bestP95Reduction === null || drop > bestP95Reduction) {
          bestP95Reduction = drop;
          bestRunId = report.id ?? null;
          bestRoute = routeLabel(report.route);
        }
      }
      if (Number.isFinite(base.queriesPerRequest) && Number.isFinite(candidate.queriesPerRequest)) {
        totalSqlSavedPerReq += Math.max(0, base.queriesPerRequest - candidate.queriesPerRequest);
      }
    }
  }

  return {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    sourceLog: displaySourceLog(resolvedLog),
    sha: shas[0] ?? null,
    shas,
    window: parsed.window,
    counts,
    highlights: {
      bestRunId,
      bestRoute,
      bestP95Reduction,
      totalSqlSavedPerReq,
      prs,
    },
    inventory,
    recoveryEvents: parsed.recoveryEvents,
    missingRuns,
    runs: reports,
    _logPath: resolvedLog || null,
  };
}

export function stripInternalFields(combined) {
  const { _logPath, ...publicReport } = combined;
  void _logPath;
  return publicReport;
}

export function defaultOutputPath(combined, filename = 'morning.json') {
  if (!combined?._logPath) return null;
  return join(dirname(combined._logPath), filename);
}

async function main() {
  const args = process.argv.slice(2);
  const noWrite = args.includes('--no-write');
  const logIndex = args.indexOf('--log');
  const logPath = logIndex >= 0 ? args[logIndex + 1] : undefined;
  const outIndex = args.indexOf('--out');
  const explicitOut = outIndex >= 0 ? args[outIndex + 1] : undefined;
  if (logIndex >= 0 && !logPath) throw new Error('--log requires a file path');
  if (outIndex >= 0 && !explicitOut) throw new Error('--out requires a file path');

  const combined = await buildCombinedReport({ logPath });
  const payload = stripInternalFields(combined);
  const json = JSON.stringify(payload, null, 2) + '\n';
  const outPath = explicitOut ? resolve(explicitOut) : defaultOutputPath(combined, 'morning.json');
  if (!noWrite && outPath) {
    await writeFile(outPath, json, 'utf8');
  }
  process.stdout.write(json);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
