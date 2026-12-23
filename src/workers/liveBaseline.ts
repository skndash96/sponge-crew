import { execFile, fork, spawn } from 'node:child_process';
import { createServer, connect } from 'node:net';
import { dirname } from 'node:path';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { prepareK6Scripts } from './k6Scripts.js';
import type { InventoryRoute } from './routeInventory.js';

import { instrumentation, profile, type Profile } from './profiler.js';
import { guardDatabase } from './processGuard.js';
import { degraded } from './performance.js';
import { crewMessages, emit } from '../pipeline/crewLog.js';

const exec = promisify(execFile);
const systemPath = '/usr/bin:/bin:/usr/local/bin';

async function baselinePath(signal: AbortSignal) {
  // Debian installs PostgreSQL server commands outside the standard system PATH.
  const bindir = await exec('/usr/bin/pg_config', ['--bindir'], {
    env: { PATH: systemPath }, signal, timeout: 5000,
  }).then(({ stdout }) => stdout.trim(), (error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return /^\/usr\/lib\/postgresql\/[0-9]+\/bin$/.test(bindir) ? `${systemPath}:${bindir}` : systemPath;
}
export type Sample = ReturnType<typeof measurements> & { profile: Profile; startedAt: string; finishedAt: string };
export type Step = <T>(name: string, action: () => Promise<T>) => Promise<T>;

export function measurements(summary: { metrics: Record<string, Record<string, number>> }) {
  function value(name: string, key: string) {
    const n = summary.metrics[name]?.[key];
    if (!Number.isFinite(n) || n < 0) throw new Error(`Missing or invalid k6 metric: ${name}.${key}`);
    return n;
  }
  const requests = value('http_reqs', 'count');
  if (!requests || value('checks', 'passes') + value('checks', 'fails') !== requests) {
    throw new Error('Expected one completed response check per request');
  }
  return {
    requests, requestsPerSecond: value('http_reqs', 'rate'), failureRate: value('http_req_failed', 'value'),
    failedChecks: value('checks', 'fails'),
    latencyMs: { mean: value('http_req_duration', 'avg'), p50: value('http_req_duration', 'med'),
      p95: value('http_req_duration', 'p(95)'), p99: value('http_req_duration', 'p(99)') },
  };
}

// Bind the demo app on an OS-assigned loopback port. Only send its address after listen succeeds.
const launcher = `import { createApp } from './src/app.js';
import { database } from './src/db.js';
const db = database(process.env.DATABASE_URL);
${instrumentation}
const server = createApp(db).listen(process.env.CREW_SOCKET || { port: 0, host: '127.0.0.1' }, () => process.send(process.env.CREW_SOCKET ? 'ready' : server.address().port));
process.once('disconnect', () => server.close(() => db.pool.end()));
`;

export async function runLocalBaseline(input: {
  repo: string; sha: string; route: InventoryRoute; output: string; seconds: number; vus: number; signal: AbortSignal;
  files?: Record<string, string>; segments?: number; adaptive?: boolean; checkpoint?: Step;
}) {
  const { sha, route, seconds, vus, output, signal } = input;
  const count = input.segments ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 20) throw new Error('Expected 1–20 segments');
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300 || !Number.isInteger(vus) || vus < 1 || vus > 5) {
    throw new Error('Local limits: 1–300 seconds and 1–5 VUs');
  }
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Expected a pinned Git SHA');
  const path = await baselinePath(signal);
  const root = await mkdtemp(join(tmpdir(), 'crew-'));
  const cwd = join(root, 'app');
  const data = join(root, 'db');
  const env = { PATH: path, HOME: root, LANG: 'C', SEED_SCALE: 'small',
    DATABASE_URL: `postgresql://crew@localhost/postgres?host=${encodeURIComponent(root)}` };
  const options = { cwd, env, timeout: 90000, signal };
  const release = await guardDatabase(root, data, path);
  let initialized = false;
  try {
    if (!/^\/[A-Za-z0-9_./-]+$/.test(root) || Buffer.byteLength(root) > 88) throw new Error('Set TMPDIR to a short, simple absolute path for PostgreSQL');
    await exec('git', ['clone', '--no-hardlinks', '--no-checkout', '--', resolve(input.repo), cwd], { ...options, cwd: root });
    await exec('git', ['checkout', '--detach', sha], options);
    for (const [path, source] of Object.entries(input.files ?? {})) {
      if (!/^src\/[\w-]+\.js$/.test(path) || !(await lstat(join(cwd, path))).isFile()) throw new Error('Expected an existing application source file');
      await writeFile(join(cwd, path), source);
    }
    await exec('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--fetch-retries=0'], {
      ...options, env: { ...env, npm_config_cache: process.env.npm_config_cache ?? join(process.env.HOME!, '.npm') },
    });
    const generated = await prepareK6Scripts({ crewRoot: cwd, endpoints: [route], k6Env: env });
    const script = generated.scripts[0];
    if (script?.validation !== 'passed') throw new Error(`Script not validated: ${generated.skipped[0]?.reason ?? 'k6 unavailable'}`);
    await exec('npm', ['run', 'lint'], options);
    await writeFile(join(output, 'workload.js'), await readFile(join(cwd, script.path)));
    await exec('initdb', ['-D', data, '-U', 'crew', '--auth-local=trust', '--auth-host=reject', '--encoding=UTF8', '--no-locale'], { ...options, cwd: root });
    initialized = true;
    await exec('pg_ctl', ['-D', data, '-l', join(root, 'pg.log'), '-o', `-c listen_addresses= -k ${root}`, '-w', 'start'], { ...options, cwd: root });
    for (const file of ['migrate', 'seed']) await exec(process.execPath, [`scripts/${file}.js`], options);
    const entry = join(cwd, '.crew-local.mjs');
    await writeFile(entry, launcher, { flag: 'wx' });
    // The live profile runs both variants in identical networkless namespaces.
    // Only the trusted controller holds the loopback listener and k6 process.
    const isolated = !!input.checkpoint || !!input.files;
    const ipc = join(root, 'ipc');
    const proxy = createServer(client => {
      const app = connect(join(ipc, 'http'));
      client.on('error', () => app.destroy());
      app.on('error', () => client.destroy());
      client.on('close', () => app.destroy());
      app.on('close', () => client.destroy());
      client.pipe(app).pipe(client);
    });
    if (isolated) {
      await mkdir(ipc);
      await exec(process.execPath, ['--input-type=module', '-e', `
        import pg from 'pg';
        const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
        await client.connect();
        await client.query('CREATE ROLE reader LOGIN; GRANT SELECT ON ALL TABLES IN SCHEMA public TO reader');
        await client.end();
      `], options);
      await writeFile(join(data, 'pg_hba.conf'), 'local postgres reader trust\n');
      await exec('pg_ctl', ['-D', data, 'reload'], options);
    }
    const server = isolated ? spawn('/usr/bin/bwrap', ['--unshare-all', '--die-with-parent', '--new-session', '--proc', '/proc', '--dev', '/dev',
      '--tmpfs', '/tmp', '--ro-bind', '/usr', '/usr', '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
      '--ro-bind', dirname(process.execPath), '/runtime', '--ro-bind', cwd, '/app', '--chdir', '/app',
      '--bind', ipc, '/ipc', '--ro-bind', join(root, '.s.PGSQL.5432'), '/pg/.s.PGSQL.5432',
      '/runtime/node', '/app/.crew-local.mjs'], { cwd, env: { PATH: '/usr/bin', HOME: '/tmp', CREW_SOCKET: '/ipc/http',
        DATABASE_URL: 'postgresql://reader@localhost/postgres?host=%2Fpg' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
      : fork(entry, [], { cwd, env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exited = once(server, 'exit');
    try {
      const ready = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      let [port] = await Promise.race([once(server, 'message', { signal: ready }), exited.then(() => { throw new Error('App exited before startup'); })]);
      if (isolated) {
        if (port !== 'ready') throw new Error('Invalid app readiness');
        proxy.listen(0, '127.0.0.1');
        await once(proxy, 'listening', { signal: ready });
        const address = proxy.address();
        if (!address || typeof address === 'string') throw new Error('Missing proxy address');
        port = address.port;
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid app port');
      const run = async (name: string, args: string[]) => {
        const file = join(output, `${name}.json`);
        await exec('setpriv', ['--pdeathsig', 'TERM', 'k6', 'run', '--no-usage-report', '--quiet', '--summary-export', file,
          '--summary-trend-stats', 'avg,med,p(95),p(99)', ...args, script.path], {
          ...options, timeout: (seconds + 45) * 1000, env: { ...env, BASE_URL: `http://127.0.0.1:${port}` },
        });
        const stats = measurements(JSON.parse(await readFile(file, 'utf8')));
        if (stats.failureRate || stats.failedChecks) throw new Error(`${name} response failures; see ${file}`);
        return stats;
      };
      await run('smoke', ['--iterations', '1', '--vus', '1']);
      emit(crewMessages.smokePassed());
      const samples: Sample[] = [];
      for (let i = 1; i <= count; i++) {
        const measure = async () => {
          await profile(server, signal);
          const startedAt = new Date().toISOString();
          const stats = await run(`segment-${i}`, ['--duration', `${seconds}s`, '--vus', String(vus)]);
          return { ...stats, startedAt, finishedAt: new Date().toISOString(), profile: await profile(server, signal) };
        };
        samples.push(await (input.checkpoint ? input.checkpoint(`segment-${i}`, measure) : measure()));
        if (input.adaptive && degraded(samples)) break;
      }
      return { sha, route, script, seconds, vus, seed: 'small', ...samples[0], samples, degradationAt: degraded(samples) };
    } finally {
      if (proxy.listening) proxy.close();
      if (server.connected) server.disconnect();
      const kill = setTimeout(() => server.kill('SIGKILL'), 3000);
      try { await exited; } finally { clearTimeout(kill); }
    }
  } finally {
    await release();
    if (initialized) {
      const stopped = await exec('pg_ctl', ['-D', data, 'status'], { cwd: root, env }).then(() => false, err => err.code === 3);
      if (!stopped) await exec('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop'], { cwd: root, env, timeout: 30000 });
    }
    await rm(root, { recursive: true, force: true });
  }
}
