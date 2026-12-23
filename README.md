# 🧽 Sponge Crew

**Go to sleep with slow APIs. Wake up to a fix you can review.**

Sponge Crew discovers API routes, measures database work under load, and tests a proposed fix against the original code. When the improvement holds, it opens **one draft pull request** with the patch, the k6 workload, and the before-and-after results. You decide whether to merge.

**[Run your first investigation →](#run-your-first-investigation)**

## Watch the night shift

```bash
npm run replay                    # line-by-line playback of the 6h22m log
npm run replay -- --summary-only  # median measurements of the last run
```

Replays the last run or the supplied run ID in `runs/live/`. No install or credentials needed.

> **Example:** In [Sponge Store PR #6](https://github.com/skndash96/sponge-demo-app/pull/6), batching order lookups reduced SQL calls from 42 to 3 per request. Median segment p95 fell from 49.73 ms to 5.75 ms. This was a local test with five virtual users and four five-minute segments per version, not a production estimate.

## Architecture

```mermaid
flowchart TD
    A[Explorer: discover routes with Tirion] --> B[Soaker: build and run k6 workloads]
    B --> C[Baseliner: measure latency and SQL calls]
    C --> D{Bottleneck found?}
    D -->|No| R[Morning report]
    D -->|Yes| E[Fixer: change app code in isolation]
    E --> F[Lint, test and repeat the workloads]
    F --> G{Faster without regressions?}
    G -->|Retry within budget| E
    G -->|No retries left| R
    G -->|Yes| H[Reporter: bundle fix, k6 script and results]
    H --> R
    H -->|GitHub configured| I[One draft PR]
    I --> J[GitHub Actions: run tests and SonarScanner]
    J --> K[SonarQube Cloud: report quality gate on PR]
    K --> L[Human review and merge decision]
```

The crew pins the app revision and uses disposable PostgreSQL databases. It tests one target route and a second route as a control. The fixer can change application code, not the benchmark used to judge it.

**k6 measures performance before the PR. SonarQube Cloud checks code quality after it opens.** In [Sponge Store](https://github.com/skndash96/sponge-demo-app), GitHub Actions runs the tests and sends the code analysis to SonarQube Cloud. Reviewers see the quality gate alongside the test results on the PR. Both passed in the given demo.

### Workers and pipeline

Each worker is a small module under `src/workers/`, orchestrated by `src/pipeline/liveRun.ts`:

| Worker | Role |
|---|---|
| `tirionExplorer.ts`, `routeInventory.ts` | **Explorer**: read-only Tirion Ask analysis of the pinned SHA produces the HTTP route inventory. |
| `k6Scripts.ts`, `liveBaseline.ts`, `profiler.ts`, `processGuard.ts` | **Soaker / Baseliner**: boots the pinned app on loopback with a disposable PostgreSQL instance, instruments `db.query`, then runs a smoke check followed by bounded k6 segments. The workload is written before any fix exists and is compared byte-for-byte after verification. |
| `liveFixer.ts` | **Fixer**: asks Tirion for a repair inside a Bubblewrap sandbox, returning only proposed files; it cannot edit the benchmark or the profile. |
| `combinedPublisher.ts`, `src/sonar/gateClient.ts` | **Reporter**: compares candidate vs. baseline and control, bundles the fix, k6 script and `summary.json`, and opens **one draft PR** via the GitHub API. `gateClient.ts` reads the SonarQube Cloud quality gate for the report. |
| `liveJournal.ts`, `ledger.ts`, `crewLog.ts` | **Journal / logging**: atomic per-step checkpoints, a kernel-held writer lock, and the shared `<ISO> <agent>: <message>` log format used by live runs and the replayed log. |

### Crash recovery

Every step in `runs/live/<run-id>/` writes `.step-<name>.json` atomically before moving on. A `flock` helper holds `.writer.lock` for the whole run; the kernel releases that lock even if the process is `SIGKILL`ed, and the lock file is never unlinked (competing writers lock the same inode). Actions are written to tolerate a crash between a side effect and its checkpoint. Restarting with the same `CREW_RUN_ID` replays saved checkpoints instead of rerunning completed work. `SIGINT`/`SIGTERM` abort cleanly after the current checkpoint.

### How it is tested

- `npm test`: 38 Vitest units with coverage, including a real `SIGKILL` test of `withJournal` (`test/liveJournal.test.ts`).
- `npm run recovery`: journal and publisher recovery tests.
- `npm run lint`, `npm run build`, `npm run doctor`: static checks and local tool readiness.
- `npm run crash`: end-to-end kill/resume demonstration (see below).

## Run your first investigation

`npm start` investigates a local copy of Sponge Store. With GitHub configured, it automatically opens **one draft PR** if the fix passes verification. Without a token, results stay local.

```bash
npm run setup        # Once: install dependencies, clone the app and check your tools
npm start            # Run the investigation
npm run report       # Print the latest morning.json
npm run report:html  # Generate a styled morning.html next to it
```

`npm run report:html [run-id]` turns any `morning.json` into a self-contained HTML report with before/after bars, SQL statement breakdown, run metadata and the PR link — no external assets or network needed. Open `runs/live/night-04/morning.html` to see the published example.

<details>
<summary>What do I need installed?</summary>

Use a non-root Linux account with Node.js 22+, npm, Git, Bash, util-linux (`flock`), PostgreSQL 16 server tools, k6, Bubblewrap with user namespaces enabled, and Tirion with model access. You don’t need a running database. Run `npm run doctor` to check your tools.
</details>

<details>
<summary>Inject a crash and test recovery</summary>

`npm run crash` launches its own `recovery-*` run, sends `SIGKILL` as soon as `baseline-segment-2` starts, waits 1.5s, checks that `.step-baseline-segment-1.json` was not touched, relaunches with the same run ID, replays the saved checkpoints, and finishes with `crew: Verified: first segment retained, run resumed, report status <STATUS>`. It unsets `CREW_GITHUB_TOKEN` and sets `CREW_PUBLISH=false` automatically.

To do it yourself: run `CREW_RUN_ID=my-run npm start -- --run-now`, then press `Ctrl-C` (SIGINT) or `kill -9 <pid>` mid-segment, and run the exact same `CREW_RUN_ID=my-run npm start -- --run-now` again. Starting a second writer for the same run ID while one is active fails with `Run already has an active writer`.
</details>

<details>
<summary>Connect GitHub</summary>

Use `npm start --no-publish` to skip github publishing when running the agents.

Set `CREW_GITHUB_TOKEN` through your shell or secret manager with **Contents** and **Pull requests** read/write access to `skndash96/sponge-demo-app`. The crew never merges.

To publish as a GitHub App instead of a personal token, keep the App's private key outside the repository and mint a short-lived installation token:

```bash
export GITHUB_APP_ID=6358204
export GITHUB_APP_PRIVATE_KEY_PATH=/path/to/github-app.pem
export CREW_GITHUB_TOKEN="$(npm run --silent app-token)"
npm start
```

`npm run app-token` finds the installation for `skndash96/sponge-demo-app` (override with `GITHUB_APP_REPO` or `GITHUB_APP_INSTALLATION_ID`) and prints only the token to stdout; installation details go to stderr.

</details>

<details>
<summary>Run daily with cron</summary>

Add this to `crontab -e` for a 2 AM run. Replace the path and make sure cron can access your tools and credentials.

```cron
0 2 * * * cd /path/to/sponge-crew && npm start -- --if-changed
```

Keep the local app checkout current. `--if-changed` skips revisions already processed by a previous `--if-changed` run.

</details>

## Environment variables

Set them in the shell before `npm start`; `.env` files are not loaded automatically. Full list: [.env.example](.env.example).

| Variable | When | Purpose |
|---|---|---|
| `CREW_APP_DIR` (`../sponge-demo-app`) | Live run | Local checkout of Sponge Store; its `HEAD` SHA is pinned at the start. |
| Tirion provider credentials | Live run | Model access for read-only route exploration and sandboxed repairs. `npm run replay` needs none. |
| `CREW_RUN_ID` | Optional | Reuse to resume from checkpoints; auto-generated otherwise. |
| `CREW_ROUTE_ID`, `CREW_INVENTORY_LEDGER` | Optional | Target a specific route or reuse a completed exploration at the pinned SHA. |
| `CREW_BENCH_VUS` (`2`), `CREW_BENCH_SECONDS` (`3`), `CREW_LIVE_SEGMENTS` (`4`), `CREW_FIX_ATTEMPTS` (`1`) | Optional | Bounded load and retry limits (max 5 VUs, 300 s/segment, 10 segments, 3 attempts). |
| `CREW_RUNS_DIR` (`runs`) | Optional | Where checkpoints, k6 outputs and `morning.json` are written. |
| `CREW_PUBLISH` (`true` when a token is set), `CREW_APP_BASE_BRANCH` (`main`) | Optional | PR publishing switch and base branch; set `CREW_PUBLISH=false` to stay local. |
| `CREW_GITHUB_TOKEN` | Optional | PAT or installation token with **Contents** + **Pull requests** write on `sponge-demo-app`; enables draft PRs. |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY_PATH`, `GITHUB_APP_REPO`, `GITHUB_APP_INSTALLATION_ID` | Optional | Mint an installation token with `npm run app-token` instead of using a PAT. |
| `OMEGA_MODEL_API_KEY`, `OMEGA_MODEL_BASE_URL`, `OMEGA_MODEL` | Optional | Non-echo model configuration. |
| `OMEGA_TOOL_SEARCH_DOCS_*`, `OMEGA_TOOL_CREATE_TICKET_*` | Optional | Generated capability sources and approval policies. |
| `DEMO_DELAY` (`80`) | Replay only | Milliseconds per log line; `0` prints instantly. |

### AI Tools used
- Gemini (for hackathon ideation only)
