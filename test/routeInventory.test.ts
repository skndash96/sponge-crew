import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareRouteInventories, parseInventory, readRouteInventory, routeId } from '../src/workers/routeInventory.js';

const first = { method: 'get', path: '/items/:id', source: 'src/items.js', fixture: '/items/42' };
const second = { method: 'GET', path: '/other', source: 'src/other.js' };

test('canonical identities, ownership matches, shared changes and removed routes', () => {
  const before = parseInventory([second, first, { method: 'HEAD', path: '/legacy' }]);
  const head = parseInventory([first, second]);
  assert.equal(head[0].id, routeId('GET', '/items/:id'));
  assert.match(head[0].id, /^[\w-]+$/);
  assert.equal(head[0].method, 'GET');
  const direct = compareRouteInventories(head, before, ['src/items.js']);
  assert.deepEqual(direct.endpoints, [head[0]]);
  assert.deepEqual(direct.removed.map(route => route.path), ['/legacy']);
  assert.deepEqual(compareRouteInventories(head, before, ['lib/shared.js', 'lib/shared.js']).endpoints, head);
  const changed = parseInventory([{ ...first, fixture: '/items/43' }, second]);
  assert.deepEqual(compareRouteInventories(changed, before, []).endpoints, [changed[0]]);
  assert.equal(changed[0].id, head[0].id);
  assert.throws(() => parseInventory([first, { ...first, method: 'GET' }]), /Duplicate/);
  assert.throws(() => parseInventory([{ ...first, source: '../other.js' }]), /source/);
});

test('uses detached pinned app commits, handles a pre-protocol baseline and cleans up', async t => {
  const appRepo = await mkdtemp(join(tmpdir(), 'crew-app-test-'));
  t.after(() => rm(appRepo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: appRepo, encoding: 'utf8' }).trim();
  const commit = (message: string) => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  await writeFile(join(appRepo, 'README.md'), 'legacy');
  const legacy = commit('Legacy');
  await mkdir(join(appRepo, 'scripts'));
  const script = join(appRepo, 'scripts/api-inventory.js');
  await writeFile(script, `console.log(${JSON.stringify(JSON.stringify([second]))});`);
  const base = commit('Base');
  await writeFile(script, `console.log(${JSON.stringify(JSON.stringify([first]))});`);
  const head = commit('Head');
  await writeFile(script, 'throw new Error("dirty checkout must not run");');

  const result = await readRouteInventory({ appRepo, appHead: head, lastAnalyzedSha: base });
  assert.deepEqual(result.endpoints, parseInventory([first]));
  assert.deepEqual(result.removed, parseInventory([second]));
  assert.deepEqual(result.files, ['scripts/api-inventory.js']);
  assert.deepEqual((await readRouteInventory({ appRepo, appHead: head, lastAnalyzedSha: legacy })).endpoints, result.endpoints);
  await assert.rejects(readRouteInventory({ appRepo, appHead: legacy }), /Cannot find module/);
  assert.equal(git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).length, 1);
  assert.match(git('status', '--porcelain'), /M scripts\/api-inventory.js/);
});
