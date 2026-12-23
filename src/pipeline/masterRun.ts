import { appendFileSync, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { appGit } from '../workers/explorer.js';
import { parseInventory, readRouteInventory, type InventoryRoute } from '../workers/routeInventory.js';
import { analyzeWithTirion } from '../workers/tirionExplorer.js';
import { writeAtomic } from './ledger.js';
import { crewMessages, emit, event, setLogSink } from './crewLog.js';
import { liveRun } from './liveRun.js';

export const MASTER_ID_PATTERN = /^\d{4}-\d{2}-\d{2}-\d{3,}$/;

export function isMasterRunId(id: string): boolean {
  return MASTER_ID_PATTERN.test(id);
}

export function shortRouteId(routeId: string): string {
  const match = /^route-([0-9a-f]{12})/i.exec(routeId);
  if (match) return `route-${match[1].toLowerCase()}`;
  const cleaned = routeId.replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 24);
  return cleaned || 'route';
}

export function isEligibleGetRoute(route: InventoryRoute): boolean {
  return route.method === 'GET' && (Boolean(route.fixture) || !/[:{[]/.test(route.path));
}

export function selectMasterTargets(inventory: InventoryRoute[], endpoints: InventoryRoute[]): {
  control: InventoryRoute | null;
  targets: InventoryRoute[];
} {
  const allEligible = inventory.filter(isEligibleGetRoute);
  const control = allEligible.find(route => !route.fixture) ?? null;
  const changedEligible = endpoints.filter(isEligibleGetRoute);
  const targets = control
    ? changedEligible.filter(route => route.id !== control.id)
    : changedEligible;
  return { control, targets };
}

export async function nextMasterRunId(runsRoot: string, now: Date = new Date()): Promise<string> {
  const date = now.toISOString().slice(0, 10);
  const pattern = new RegExp(`^${date}-(\\d+)$`);
  let maxSeq = 0;
  for (const name of await readdir(runsRoot).catch(() => [])) {
    const match = pattern.exec(name);
    if (!match) continue;
    const seq = Number(match[1]);
    if (Number.isInteger(seq) && seq > maxSeq) maxSeq = seq;
  }
  return `${date}-${String(maxSeq + 1).padStart(3, '0')}`;
}

export interface MasterTarget {
  id: string;
  routeId: string;
  method: string;
  path: string;
}

export interface MasterCompleted {
  id: string;
  routeId: string;
  status: string;
}

export interface MasterManifest {
  schemaVersion: 1;
  id: string;
  sha: string;
  lastAnalyzedSha: string | null;
  repo: string;
  createdAt: string;
  updatedAt: string;
  control: InventoryRoute | null;
  inventory: InventoryRoute[];
  endpoints: InventoryRoute[];
  targets: MasterTarget[];
  completed: MasterCompleted[];
}

export interface MasterRunResult {
  id: string;
  sha: string;
  status: string;
  logPath: string;
  reports: Array<{ id: string; routeId: string; status: string }>;
}

interface ShiftReportModule {
  buildCombinedReport: (opts: { runsRoot: string; logPath: string }) => Promise<Record<string, unknown>>;
  stripInternalFields: (combined: Record<string, unknown>) => Record<string, unknown>;
}

interface ReportHtmlModule {
  renderCombinedReport: (combined: Record<string, unknown>, opts?: { icon?: string }) => string;
}

function findPackageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, 'scripts', 'shift-report.mjs'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

async function writeCombinedArtifacts(runsRoot: string, masterDir: string, logPath: string): Promise<void> {
  const pkgRoot = findPackageRoot();
  const shiftMod = await import(pathToFileURL(join(pkgRoot, 'scripts', 'shift-report.mjs')).href) as ShiftReportModule;
  const htmlMod = await import(pathToFileURL(join(pkgRoot, 'scripts', 'report-html.mjs')).href) as ReportHtmlModule;
  const combined = await shiftMod.buildCombinedReport({ runsRoot, logPath });
  const json = JSON.stringify(shiftMod.stripInternalFields(combined), null, 2) + '\n';
  await writeFile(join(masterDir, 'morning.json'), json, 'utf8');
  const icon = await readFile(join(pkgRoot, 'sponge.png')).then(b => b.toString('base64')).catch(() => '');
  const html = htmlMod.renderCombinedReport(combined, { icon });
  await writeFile(join(masterDir, 'morning.html'), html, 'utf8');
  emit(crewMessages.report('COMBINED', join(masterDir, 'morning.html')));
}

async function readLastSha(liveRoot: string): Promise<string | null> {
  const raw = await readFile(join(liveRoot, 'last.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  });
  const parsed = JSON.parse(raw) as { sha?: unknown };
  return typeof parsed.sha === 'string' && parsed.sha.length > 0 ? parsed.sha : null;
}

export async function runMaster(
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  options: { ifChanged?: boolean; id?: string; now?: Date } = {},
): Promise<MasterRunResult> {
  const ifChanged = Boolean(options.ifChanged);
  const runsRoot = resolve(env.CREW_RUNS_DIR ?? 'runs');
  const liveRoot = join(runsRoot, 'live');
  await mkdir(runsRoot, { recursive: true });
  await mkdir(liveRoot, { recursive: true });

  const masterId = options.id ?? await nextMasterRunId(runsRoot, options.now);
  if (!isMasterRunId(masterId)) throw new Error(`Invalid master run ID: ${masterId}`);
  const masterDir = join(runsRoot, masterId);
  const logPath = join(masterDir, 'night-shift.log');
  const manifestPath = join(masterDir, 'manifest.json');
  const ledgerPath = join(masterDir, 'explore-ledger.json');
  await mkdir(masterDir, { recursive: true });

  setLogSink(line => {
    appendFileSync(logPath, `${line}\n`, 'utf8');
  });

  try {
    const existingRaw = await readFile(manifestPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });

    let manifest: MasterManifest;
    if (existingRaw) {
      manifest = JSON.parse(existingRaw) as MasterManifest;
      manifest.inventory = parseInventory(manifest.inventory);
      manifest.endpoints = parseInventory(manifest.endpoints);
      emit(event('crew', `resuming master run ${masterId} (${manifest.completed.length}/${manifest.targets.length} routes done)`));
    } else {
      const repo = resolve(env.CREW_APP_DIR ?? '../sponge-demo-app');
      emit(crewMessages.step('pin'));
      const sha = (await appGit(repo, 'rev-parse', 'HEAD^{commit}')).trim();
      emit(crewMessages.pinned(sha));
      const lastAnalyzedSha = ifChanged ? await readLastSha(liveRoot) : null;

      if (ifChanged && lastAnalyzedSha === sha) {
        emit(event('crew', `no new commits since ${sha.slice(0, 12)}; skipping shift`));
        return { id: masterId, sha, status: 'UNCHANGED', logPath, reports: [] };
      }

      emit(crewMessages.step('explore'));
      const discovery = await readRouteInventory(
        { appRepo: repo, appHead: sha, lastAnalyzedSha },
        input => analyzeWithTirion(input, env.CREW_EXPLORER_CONFIG_SET),
      );
      emit(crewMessages.inventory(discovery.inventory.length, sha));
      if (lastAnalyzedSha) {
        emit(event('explorer', `${discovery.endpoints.length} new/changed route(s) since ${lastAnalyzedSha.slice(0, 12)}`));
      }

      const { control, targets } = selectMasterTargets(discovery.inventory, discovery.endpoints);
      const nowIso = (options.now ?? new Date()).toISOString();
      manifest = {
        schemaVersion: 1,
        id: masterId,
        sha,
        lastAnalyzedSha,
        repo,
        createdAt: nowIso,
        updatedAt: nowIso,
        control,
        inventory: discovery.inventory,
        endpoints: discovery.endpoints,
        targets: targets.map(route => ({
          id: `${masterId}-${shortRouteId(route.id)}`,
          routeId: route.id,
          method: route.method,
          path: route.path,
        })),
        completed: [],
      };
      await writeAtomic(ledgerPath, {
        spec: { appHead: sha },
        steps: {
          explore: {
            status: 'completed',
            result: { appHead: sha, inventory: discovery.inventory },
          },
        },
      });
      await writeAtomic(manifestPath, manifest);
      emit(event('crew', `master run ${masterId} queued ${manifest.targets.length} route(s)`));
    }

    const doneIds = new Set(manifest.completed.map(item => item.id));
    for (const target of manifest.targets) {
      if (doneIds.has(target.id)) continue;
      signal.throwIfAborted();
      emit(crewMessages.runId(target.id));
      const childEnv: NodeJS.ProcessEnv = {
        ...env,
        CREW_RUN_ID: target.id,
        CREW_ROUTE_ID: target.routeId,
        CREW_INVENTORY_LEDGER: ledgerPath,
      };
      const report = await liveRun(childEnv, target.id, signal, ifChanged, {
        skipLastUpdate: true,
        lastAnalyzedSha: manifest.lastAnalyzedSha,
      });
      manifest.completed.push({ id: target.id, routeId: target.routeId, status: report.status });
      manifest.updatedAt = new Date().toISOString();
      await writeAtomic(manifestPath, manifest);
      doneIds.add(target.id);
    }

    const allClean = manifest.completed.every(item => ['PUBLISHED', 'STABLE', 'LOCAL_ONLY'].includes(item.status));
    if (ifChanged && allClean) {
      await writeAtomic(join(liveRoot, 'last.json'), { sha: manifest.sha });
    }

    if (manifest.completed.length > 0) {
      await writeCombinedArtifacts(runsRoot, masterDir, logPath);
    }

    const needsHuman = manifest.completed.some(item => item.status === 'NEEDS_HUMAN');
    return {
      id: masterId,
      sha: manifest.sha,
      status: manifest.completed.length === 0 ? 'UNCHANGED' : needsHuman ? 'NEEDS_HUMAN' : 'COMPLETED',
      logPath,
      reports: manifest.completed,
    };
  } finally {
    setLogSink(null);
  }
}
