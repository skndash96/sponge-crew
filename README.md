# Sponge Crew

Sponge Crew inspects committed changes in `../sponge-demo-app`, prepares k6 scripts, and rehearses an overnight performance investigation. **The performance samples, fixes, and verdicts are simulated.** Discovery invokes a real Tirion provider; only the optional script publisher writes to GitHub.

## Run

Use Node.js 22+, npm, Git, POSIX `sh`, and util-linux `flock` (Linux or WSL). Configure the Tirion CLI and provider before starting discovery. Tests use injected analyzers and fake remotes instead.

```sh
npm ci
npm start -- --run-now    # run or resume today's UTC ledger
npm start -- --tick       # one schedule check, suitable for cron
npm start                 # check every minute for the latest 02:00 UTC slot
```

Export settings from [.env.example](.env.example) in the process environment. `CREW_APP_DIR` selects the checkout. Use a fresh `CREW_RUNS_DIR` for an independent rehearsal, not to resume an interrupted one. The default segment represents 15 minutes; `CREW_WORKER_SLEEP_MS` controls actual pauses. `CREW_DEGRADE_AT_SEGMENT=0` simulates a stable discovery window.

The explorer uses Tirion’s Ask model (GPT-6.2 Sol in the current setup). To override it just for the explorer, set `CREW_EXPLORER_CONFIG_SET` to a named Tirion config set with a `roles.ask` selection. Other workers are deterministic or simulated and do not call a model. The run log records the explorer’s invocation outcome and duration, not raw provider output.

## Follow a run

Start with [the CLI](src/cli.ts), then [the pipeline](src/pipeline/run.ts). [Contracts](src/pipeline/contracts.ts) define the data passed between [five workers](src/workers/stubWorkers.ts).

1. **Explorer** uses read-only Tirion analysis on isolated committed snapshots. The first run inventories HEAD. Later runs compare the latest eligible baseline with HEAD, skipping unchanged trees. `CREW_LAST_ANALYZED_SHA` overrides that baseline. No route export or running app is required.
2. **Soaker** prepares k6 JavaScript under `artifacts/perf/k6/`. Missing fixtures, unsafe methods and conflicting manual scripts are reported, not overwritten. When installed, `k6 inspect` checks the scripts without sending load.
3. **Baseliner** interleaves repeated before-probes. The **soaker** generates fixture k6 and PostgreSQL snapshots and ranks findings. Degradation at segment 3 schedules 6 verification segments.
4. **Fixer** records a simulated draft fix per finding. The baseliner repeats the probes and the soaker runs the verification segments.
5. **Reporter** writes `artifacts/report.morning-summary.json` with comparisons, verdicts and gate outcomes. A blocked script gate or empty route selection goes straight to reporting.

Under `runs/<UTC-date>/`, `night-shift.log` describes progress and `ledger.json` records the pinned settings, commits, transitions and artifact paths. [Steps](src/pipeline/steps.ts) reuse terminal results and replay an interrupted step once. [Ledger storage](src/pipeline/ledger.ts) locks the runs root and atomically replaces snapshots. Failed steps require review; restarting does not reset them.

## Optional integrations

**Script PRs:** With `CREW_PUBLISH=true` and `CREW_GITHUB_TOKEN`, the publisher prepares a deterministic `perf/k6/` commit for `skndash96/sponge-demo-app` in an isolated checkout. Successful `k6 inspect` is required. Leave `CREW_SCRIPT_APPROVAL` unset first. Review `artifacts/scripts.prepare.publication-intent.json`, scripts, destination and commit. To approve that exact write, use the logged `key:commit` as `CREW_SCRIPT_APPROVAL` with the same app revision and a fresh runs directory. The publisher reconciles the branch and draft PR before retrying. It never merges.

**SonarQube Cloud:** `SONAR_MOCK=true` is the default. Real reads require `SONAR_MOCK=false`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN`, and CI metadata `SONAR_CE_TASK_ID` and `SONAR_REVISION` for the exact candidate. A missing task, stale identity, unavailable PR gate or 403 yields `NEEDS_HUMAN`. Simulated fixer branches are not queried against Cloud.

## Checks and release

```sh
npm run build
npm run lint
npm test             # Vitest + V8 → coverage/lcov.info
npm run crash-test   # SIGKILL during a step, a retry and fake PR creation
```

[CI](.github/workflows/ci.yml) uploads LCOV and runs the configured [Sonar scan](sonar-project.properties). This checks the crew repository, separately from runtime checks of app revisions.

[Omega scheduling](https://docs.futureagi.com/docs/omega/cookbook/41-nightly-scheduled-agent/) informs [schedule.ts](src/pipeline/schedule.ts). The crew uses `planOmegaDurableTaskSchedule` for due checks, not agent memory for recovery. The generated `npm run scaffold` echo example and `omega.workflow.json` are separate from the eight-stage runner. Keep `omega.agent.json` as the portable agent spec.

Before release, follow `.omega/first-run.json`, run the Omega workflow, eval, simulation and framework checks, and record evidence references (never credentials) in `.omega/first-run-evidence.json`. Use `omega first-run status --json` to review outstanding checks. The prepack guard rejects remaining scaffold stubs.
