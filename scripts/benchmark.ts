import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { appGit } from '../src/workers/explorer.js';
import { runLocalBaseline } from '../src/workers/liveBaseline.js';
import { parseInventory, readRouteInventory } from '../src/workers/routeInventory.js';
import { analyzeWithTirion } from '../src/workers/tirionExplorer.js';

async function main() {
  const repo = resolve(process.env.CREW_APP_DIR ?? '../sponge-demo-app');
  const sha = (await appGit(repo, 'rev-parse', 'HEAD^{commit}')).trim();
  const saved = process.env.CREW_INVENTORY_LEDGER;
  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => controller.abort());
  const inventory = await (async () => {
    if (!saved) return (await readRouteInventory({ appRepo: repo, appHead: sha, lastAnalyzedSha: null },
      input => analyzeWithTirion(input, process.env.CREW_EXPLORER_CONFIG_SET))).inventory;
    const ledger = JSON.parse(await readFile(saved, 'utf8'));
    const step = ledger.steps?.explore;
    if (ledger.spec?.appHead !== sha || step?.status !== 'completed' || step.result?.appHead !== sha) {
      throw new Error('Saved exploration is incomplete or does not match HEAD');
    }
    return parseInventory(step.result.inventory);
  })();
  const route = inventory.find(item => item.method === 'GET' && (process.env.CREW_ROUTE_ID
    ? item.id === process.env.CREW_ROUTE_ID : !/[:{[]/.test(item.path)));
  if (!route) throw new Error('No matching GET route in inventory');
  const root = resolve(process.env.CREW_RUNS_DIR ?? 'runs', 'benchmarks');
  await mkdir(root, { recursive: true });
  const output = await mkdtemp(join(root, 'run-'));
  console.log(`Benchmark: ${route.method} ${route.path} at ${sha}; artifacts: ${output}`);
  await writeFile(join(output, 'inventory.json'), JSON.stringify({ sha, source: saved ? 'ledger' : 'tirion', inventory }, null, 2));
  const result = await runLocalBaseline({ repo, sha, route, output, signal: controller.signal,
    seconds: Number(process.env.CREW_BENCH_SECONDS ?? 10), vus: Number(process.env.CREW_BENCH_VUS ?? 2) });
  await writeFile(join(output, 'baseline.json'), JSON.stringify(result, null, 2));
  console.log(result);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
