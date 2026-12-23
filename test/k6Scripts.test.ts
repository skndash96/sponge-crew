import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { k6ScriptName, prepareK6Scripts } from '../src/workers/k6Scripts.js';
import { parseInventory } from '../src/workers/routeInventory.js';

test('renders deterministic k6 scripts and only invokes inspect', async t => {
  const crewRoot = await mkdtemp(join(tmpdir(), 'crew-k6-test-'));
  t.onTestFinished(() => rm(crewRoot, { recursive: true, force: true }));
  const directory = join(crewRoot, 'perf/k6');
  await mkdir(directory, { recursive: true });
  const handAuthored = join(directory, k6ScriptName(parseInventory([{ method: 'GET', path: '/existing' }])[0]));
  await writeFile(handAuthored, '// hand authored');
  const k6Binary = join(crewRoot, 'k6-test-double');
  await writeFile(k6Binary, `#!${process.execPath}\nif (process.argv[2] !== 'inspect' || process.argv.length !== 4) process.exit(1);\nrequire('node:fs').appendFileSync('inspects', process.argv[2] + '\\n');\n`, { mode: 0o755 });
  const endpoints = parseInventory([
    { method: 'GET', path: '/items/:id', fixture: { path: '/items/42' } },
    { method: 'HEAD', path: '/', fixture: null },
    { method: 'GET', path: '/existing' },
    { method: 'GET', path: '/missing/:id', fixture: null },
    { method: 'POST', path: '/write', fixture: null },
    { method: 'GET', path: '/escape/:id', fixture: '/escape/..' },
    { method: 'GET', path: '/mismatch/:id', fixture: '/another/42' },
    { method: 'GET', path: '/redirect/:id', fixture: '//example.invalid' },
  ]);
  const initial = await prepareK6Scripts({ crewRoot, endpoints, k6Binary });
  assert.equal(initial.scripts.length, 2);
  assert.ok(initial.scripts.some(script => /^perf\/k6\/get-items-by-id--[a-f0-9]{16}\.js$/.test(script.path)));
  assert.ok(initial.scripts.every(script => script.status === 'created' && script.validation === 'passed'));
  assert.deepEqual(initial.skipped.map(row => row.reason).sort(), [
    'existing-file', 'missing-fixture', 'unsafe-fixture', 'unsafe-fixture', 'unsafe-fixture', 'unsafe-method',
  ]);
  const outputs = await Promise.all(initial.scripts.map(async ({ path }) => {
    const content = await readFile(join(crewRoot, path), 'utf8');
    assert.ok(content.includes('/* global __ENV:readonly */'));
    execFileSync(process.execPath, ['--input-type=module', '--check'], { input: content });
    return content;
  }));
  assert.ok(outputs.some(content => content.includes('"GET", origin.replace(/\\/$/, \'\') + "/items/42"')));
  assert.equal(await readFile(handAuthored, 'utf8'), '// hand authored');
  const again = await prepareK6Scripts({ crewRoot, endpoints: endpoints.slice().reverse(), k6Binary });
  assert.deepEqual(again.scripts, initial.scripts.map(script => ({ ...script, status: 'unchanged' })));
  assert.deepEqual(again.skipped, initial.skipped);
  assert.equal(await readFile(join(crewRoot, 'inspects'), 'utf8'), 'inspect\n'.repeat(4));
  assert.equal((await readdir(directory)).length, 3);
});

test('reports missing k6 and withholds a candidate when inspect fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crew-k6-inspect-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const endpoints = parseInventory([{ method: 'GET', path: '/read' }]);
  const k6Binary = join(root, 'inspect-fails');
  await writeFile(k6Binary, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const failed = await prepareK6Scripts({ crewRoot: root, endpoints, k6Binary });
  assert.deepEqual(failed.skipped, [{ endpointId: endpoints[0].id, reason: 'inspect-failed' }]);
  assert.deepEqual(await readdir(join(root, 'perf/k6')), []);
  const missing = await prepareK6Scripts({ crewRoot: root, endpoints, k6Binary: join(root, 'missing-k6') });
  assert.equal(missing.scripts[0].validation, 'unavailable');
});

test('updates previously generated scripts and rejects invalid IDs, fixtures, and non-directory targets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crew-k6-update-'));
  t.onTestFinished(() => rm(root, { recursive: true, force: true }));
  const k6Binary = join(root, 'missing-k6');
  const previous = parseInventory([{ method: 'GET', path: '/items/:id', fixture: '/items/1' }]);
  const updated = parseInventory([
    { method: 'GET', path: '/items/:id', fixture: '/items/2' },
    { method: 'GET', path: '/extra/:id', fixture: { path: '/extra/1', query: 'x' } as never },
    { method: 'GET', path: '/bad-type/:id', fixture: 123 as never },
    { method: 'GET', path: '/slash/:id/', fixture: '/slash/1' },
  ]);
  const first = await prepareK6Scripts({ crewRoot: root, endpoints: previous, k6Binary });
  assert.equal(first.scripts[0].status, 'created');
  const second = await prepareK6Scripts({ crewRoot: root, endpoints: updated, previous, k6Binary });
  assert.equal(second.scripts.length, 1);
  assert.equal(second.scripts[0].status, 'updated');
  assert.deepEqual(second.skipped.map(row => row.reason), ['unsafe-fixture', 'unsafe-fixture', 'unsafe-fixture']);
  const content = await readFile(join(root, second.scripts[0].path), 'utf8');
  assert.ok(content.includes('"/items/2"'));

  await assert.rejects(
    prepareK6Scripts({ crewRoot: root, endpoints: [{ ...previous[0], id: 'route-bad' }], k6Binary }),
    /Invalid endpoint ID/,
  );

  const fileRoot = await mkdtemp(join(tmpdir(), 'crew-k6-file-'));
  t.onTestFinished(() => rm(fileRoot, { recursive: true, force: true }));
  await writeFile(join(fileRoot, 'perf'), 'not a directory');
  await assert.rejects(
    prepareK6Scripts({ crewRoot: fileRoot, endpoints: previous, k6Binary }),
    /Not a real directory/,
  );
});
