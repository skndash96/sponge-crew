import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, vi, type TestContext } from 'vitest';
import { runMaster, type MasterManifest } from '../src/pipeline/masterRun.js';
import { liveRun } from '../src/pipeline/liveRun.js';
import { appGit } from '../src/workers/explorer.js';
import { parseInventory, readRouteInventory, routeId } from '../src/workers/routeInventory.js';

vi.mock('../src/pipeline/liveRun.js', () => ({ liveRun: vi.fn() }));
vi.mock('../src/workers/explorer.js', () => ({ appGit: vi.fn() }));
vi.mock('../src/workers/routeInventory.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/workers/routeInventory.js')>(),
  readRouteInventory: vi.fn(),
}));

const sha = 'a'.repeat(40);
const previous = 'b'.repeat(40);
const now = new Date('2026-12-22T22:00:00Z');
const routes = parseInventory([
  { method: 'GET', path: '/control' },
  { method: 'GET', path: '/orders/:id', fixture: '/orders/1' },
  { method: 'GET', path: '/products' },
  { method: 'GET', path: '/unresolved/:id' },
  { method: 'POST', path: '/checkout' },
]);

async function setup(t: TestContext) {
  vi.resetAllMocks();
  vi.mocked(appGit).mockResolvedValue(sha);
  const root = await mkdtemp(join(tmpdir(), 'crew-master-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'live'));
  await writeFile(join(root, 'live', 'last.json'), JSON.stringify({ sha: previous }));
  return { root, env: { CREW_RUNS_DIR: root, CREW_APP_DIR: root, CREW_PUBLISH: 'false' } };
}

test('master resumes an interrupted multi-route shift without repeating discovery or completed routes', async t => {
  const { root, env } = await setup(t);
  const id = '2026-12-22-003';
  await mkdir(join(root, '2026-12-22-002'));
  vi.mocked(readRouteInventory).mockResolvedValue({
    appHead: sha, lastAnalyzedSha: previous, inventory: routes, endpoints: routes,
    previous: [], removed: [], files: [], unresolved: [],
  });
  const controller = new AbortController();
  const saveReport = async (route: typeof routes[number], childId: string, status: string) => {
    const dir = join(root, 'live', childId);
    await mkdir(dir);
    const report = { id: childId, sha, route, status, seconds: 3, vus: 2 };
    await writeFile(join(dir, 'morning.json'), JSON.stringify(report));
    return report;
  };
  vi.mocked(liveRun).mockImplementationOnce(async (childEnv, childId, signal, ifChanged, options) => {
    assert.equal(childEnv.CREW_ROUTE_ID, routeId('GET', '/orders/:id'));
    assert.equal(childEnv.CREW_INVENTORY_LEDGER, join(root, id, 'explore-ledger.json'));
    assert.equal(signal, controller.signal);
    assert.equal(ifChanged, true);
    assert.deepEqual(options, { skipLastUpdate: true, lastAnalyzedSha: previous });
    const report = await saveReport(routes.find(route => route.id === childEnv.CREW_ROUTE_ID)!, childId, 'STABLE');
    controller.abort(new Error('interrupted after first route'));
    return report;
  });
  await assert.rejects(runMaster(env, controller.signal, { now, ifChanged: true }), /interrupted after first route/);
  const manifest: MasterManifest = JSON.parse(await readFile(join(root, id, 'manifest.json'), 'utf8'));
  assert.equal(manifest.control?.path, '/control');
  assert.deepEqual(manifest.targets.map(target => target.path), ['/orders/:id', '/products']);
  assert.deepEqual(manifest.completed, [{ id: manifest.targets[0].id, routeId: manifest.targets[0].routeId, status: 'STABLE' }]);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'live', 'last.json'), 'utf8')), { sha: previous });

  vi.mocked(liveRun).mockImplementationOnce(async (childEnv, childId) => {
    assert.equal(childEnv.CREW_ROUTE_ID, routeId('GET', '/products'));
    return saveReport(routes.find(route => route.id === childEnv.CREW_ROUTE_ID)!, childId, 'LOCAL_ONLY');
  });
  const signal = new AbortController().signal;
  const resumed = await runMaster(env, signal, { id, ifChanged: true });
  assert.equal(resumed.status, 'COMPLETED');
  assert.deepEqual(resumed.reports.map(report => report.id), manifest.targets.map(target => target.id));
  assert.equal(vi.mocked(appGit).mock.calls.length, 1);
  assert.equal(vi.mocked(readRouteInventory).mock.calls.length, 1);
  assert.equal(vi.mocked(liveRun).mock.calls.length, 2);
  assert.deepEqual(JSON.parse(await readFile(join(root, 'live', 'last.json'), 'utf8')), { sha });
  assert.equal(typeof JSON.parse(await readFile(join(root, id, 'morning.json'), 'utf8')), 'object');
  assert.match(await readFile(join(root, id, 'morning.html'), 'utf8'), /<!doctype html>/i);

  const unchanged = await runMaster(env, signal, { now, ifChanged: true });
  assert.equal(unchanged.status, 'UNCHANGED');
  assert.equal(vi.mocked(liveRun).mock.calls.length, 2);
});
