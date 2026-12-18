import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Endpoint } from '../pipeline/contracts.js';

const exec = promisify(execFile);
const commandOptions = { encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024 } as const;

export interface InventoryRoute extends Endpoint {
  /** Repository-relative exact declaring file, if known. */
  source?: string;
  /** Untrusted protocol value; script generation validates what it can use. */
  fixture?: unknown;
}

export interface RouteInventoryInput {
  appRepo: string;
  appHead: string;
  lastAnalyzedSha?: string | null;
}

export interface RouteInventoryResult {
  appHead: string;
  lastAnalyzedSha: string | null;
  inventory: InventoryRoute[];
  endpoints: InventoryRoute[];
  removed: InventoryRoute[];
  files: string[];
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function routeId(method: string, path: string): string {
  return 'route-' + createHash('sha256').update(JSON.stringify([method.toUpperCase(), path])).digest('hex');
}

export function parseInventory(value: unknown): InventoryRoute[] {
  if (!Array.isArray(value)) throw new Error('Route inventory must be a JSON array');
  const routes = new Map<string, InventoryRoute>();
  for (const [index, row] of value.entries()) {
    if (!isRecord(row) || typeof row.method !== 'string' || !/^[A-Za-z]+$/.test(row.method) ||
        typeof row.path !== 'string' || !row.path.startsWith('/') || row.path.startsWith('//') ||
        /[\\\x00-\x20\x7f]/.test(row.path)) {
      throw new Error(`Invalid route inventory entry at index ${index}`);
    }
    const method = row.method.toUpperCase();
    const { path, source, fixture } = row;
    if (source !== undefined && (typeof source !== 'string' || /[\\\x00-\x1f]/.test(source) ||
        source.split('/').some(part => !part || part === '.' || part === '..'))) {
      throw new Error(`Invalid route inventory source at index ${index}`);
    }
    const id = routeId(method, path);
    if (routes.has(id)) throw new Error(`Duplicate route inventory entry at index ${index}`);
    routes.set(id, { id, method, path, ...(source !== undefined ? { source } : {}),
      ...(fixture !== undefined ? { fixture } : {}) });
  }
  return [...routes.values()].sort((a, b) => compare(a.path, b.path) || compare(a.method, b.method));
}

/** Select added/changed routes and owners of changed files; unknown ownership widens to all current routes. */
export function compareRouteInventories(
  inventory: InventoryRoute[], previous: InventoryRoute[] | null, changedPaths: readonly string[],
): Pick<RouteInventoryResult, 'endpoints' | 'removed' | 'files'> {
  const files = [...new Set(changedPaths)].sort(compare);
  if (previous === null) return { endpoints: inventory.slice(), removed: [], files };
  const before = new Map(previous.map(route => [route.id, route]));
  const current = new Set(inventory.map(route => route.id));
  const removed = previous.filter(route => !current.has(route.id));
  const currentSources = new Set(inventory.map(route => route.source));
  if (files.some(file => !currentSources.has(file))) return { endpoints: inventory.slice(), removed, files };
  const changed = new Set(files);
  const endpoints = inventory.filter(route => {
    const prior = before.get(route.id);
    return !prior || route.source !== prior.source || JSON.stringify(route.fixture) !== JSON.stringify(prior.fixture) ||
      (files.length > 0 && (!route.source || changed.has(route.source)));
  });
  return { endpoints, removed, files };
}

/** Executes the trusted, pinned app's inventory protocol. Never executes the caller checkout's script. */
export async function readRouteInventory(input: RouteInventoryInput): Promise<RouteInventoryResult> {
  const repo = resolve(input.appRepo);
  const git = async (args: string[]) => (await exec('git', ['-C', repo, ...args], commandOptions)).stdout;
  const pin = async (ref: string) => (await git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
  const appHead = await pin(input.appHead);
  const lastAnalyzedSha = input.lastAnalyzedSha == null ? null : await pin(input.lastAnalyzedSha);
  const temp = await mkdtemp(join(tmpdir(), 'crew-route-inventory-'));
  async function readAt(sha: string, name: string): Promise<InventoryRoute[]> {
    const checkout = join(temp, name);
    await git(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', checkout, sha]);
    try {
      const { stdout } = await exec(process.execPath, ['scripts/api-inventory.js'], { ...commandOptions, cwd: checkout });
      return parseInventory(JSON.parse(stdout));
    } finally {
      await git(['worktree', 'remove', '--force', checkout]);
    }
  }
  try {
    const inventory = await readAt(appHead, 'head');
    // Older app commits may predate the protocol. Without baseline evidence, select all current routes.
    let previous: InventoryRoute[] | null = null;
    if (lastAnalyzedSha === appHead) previous = inventory;
    else if (lastAnalyzedSha !== null && await git(['ls-tree', lastAnalyzedSha, '--', 'scripts/api-inventory.js'])) {
      previous = await readAt(lastAnalyzedSha, 'base');
    }
    const output = await git(lastAnalyzedSha === null
      ? ['ls-tree', '-r', '--name-only', '-z', appHead]
      : ['diff', '--name-only', '-z', '--no-renames', lastAnalyzedSha, appHead, '--']);
    const files = output ? output.slice(0, -1).split('\0') : [];
    return { appHead, lastAnalyzedSha, inventory, ...compareRouteInventories(inventory, previous, files) };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
