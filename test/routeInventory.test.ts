import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { compareRouteInventories, parseInventory, readRouteInventory, routeId } from '../src/workers/routeInventory.js';
import { describeTirionFailure, parseTirionRouteResult, tirionRouteArgs } from '../src/workers/tirionExplorer.js';

test('restricts headless tools and accepts only successful structured output', () => {
  const args = tirionRouteArgs({ checkout: '/tmp/pinned-app', revision: 'head', baseline: 'base', changedFiles: ['app.js'] });
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '--allow-tool'), ['read_slice', 'grep', 'glob', 'list_dir']);
  assert.equal(args[args.indexOf('--mode') + 1], 'ask');
  assert.ok(!args.includes('--config-set'));
  const configured = tirionRouteArgs({ checkout: '/tmp/pinned-app', revision: 'head', baseline: null, changedFiles: [] }, 'crew-sol');
  assert.deepEqual(configured.slice(0, 2), ['--config-set', 'crew-sol']);
  assert.equal(args[args.indexOf('--prompt-permission-mode') + 1], 'fail-on-ask');
  assert.match(args.at(-1)!, /app\.js/);
  const output = { routes: [], unresolved: ['dynamic route'] };
  assert.deepEqual(parseTirionRouteResult(JSON.stringify({ exit_classification: 'success', structured_output: output })), output);
  assert.throws(() => parseTirionRouteResult('{invalid'), /invalid result JSON/);
  assert.throws(() => parseTirionRouteResult(JSON.stringify({ exit_classification: 'incomplete', structured_output: output })), /successful structured/);
});

test('classifies CLI failures without exposing raw diagnostics', () => {
  const output = (error: string) => ({ stdout: JSON.stringify({ error }) });
  assert.match(describeTirionFailure(output('another account owns /tmp')), /owned by another account/);
  assert.match(describeTirionFailure(output('Read-only file system')), /workspace state directory/);
  assert.equal(describeTirionFailure(output('API key secret-value')), 'Tirion could not authenticate its configured provider');
  assert.match(describeTirionFailure({ code: 'ENOENT' }), /not on PATH/);
  assert.match(describeTirionFailure({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true }), /output limit/);
  assert.match(describeTirionFailure({ code: 143 }), /terminated/);
  assert.match(describeTirionFailure({ stdout: 'not JSON' }), /verify the CLI provider/);
});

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

test('reads both pinned snapshots via the analyzer without running app code', async t => {
  const appRepo = await mkdtemp(join(tmpdir(), 'crew-app-test-'));
  t.onTestFinished(() => rm(appRepo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: appRepo, encoding: 'utf8' }).trim();
  const commit = (message: string) => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  const file = join(appRepo, 'app.js');
  const earlier = { ...second, source: 'app.js' };
  const later = { ...first, source: 'app.js' };
  await writeFile(file, '// base');
  const base = commit('Base');
  await writeFile(file, '// head');
  const head = commit('Head');
  await writeFile(file, 'throw new Error("dirty checkout must not run");');
  const result = await readRouteInventory({ appRepo, appHead: head, lastAnalyzedSha: base }, async (input) => {
    assert.notEqual(input.checkout, appRepo);
    assert.deepEqual(input.changedFiles, ['app.js']);
    assert.equal(await readFile(join(input.checkout, 'app.js'), 'utf8'), input.revision === base ? '// base' : '// head');
    return { routes: input.revision === base ? [earlier] : [later, { ...second, source: 'missing.js' }], unresolved: [] };
  });
  assert.deepEqual(result.endpoints, parseInventory([later]));
  assert.deepEqual(result.removed, parseInventory([earlier]));
  assert.deepEqual(result.files, ['app.js']);
  assert.match(result.unresolved[0], /no source file/);
  assert.match(git('status', '--porcelain'), /M app.js/);
});
