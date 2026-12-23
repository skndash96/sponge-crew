# 🧽 Sponge Crew

**Go to sleep with slow APIs. Wake up to a fix you can review.**

Sponge Crew finds expensive API requests, traces the database work behind them, and tests a code change against the same workload. If the numbers hold up, you get a draft pull request with the fix, the k6 script, and the evidence. You decide whether to publish it.

[See the pull request](https://github.com/skndash96/sponge-demo-app/pull/6) · [Try it locally](#try-it-locally) · [Explore the architecture](#architecture)

## One request. 42 SQL queries. Now 3.

Loading a customer's order history took two queries for the customer and orders, ten more for the item lists, and another thirty for product names. The crew replaced those last forty calls with one query and grouped the results by order.

| Customer order history | Before | After |
|---|---:|---:|
| Median segment p95 latency | 49.73 ms | **5.75 ms** |
| Throughput | 61.2 req/s | **438.8 req/s** |
| SQL calls per request | 42 | **3** |
| HTTP failure rate | 0% | **0%** |

**88.4% lower p95 latency** with no measured regression on the control route. Both GitHub test checks and SonarCloud passed on [draft PR #6](https://github.com/skndash96/sponge-demo-app/pull/6).

These are local results from two virtual users and four three-second segments per version, using a small seeded PostgreSQL database. They show the effect of batching on this workload, not a production capacity estimate.

### Verify the numbers in seconds

From the repository root, with Node.js 22+ and npm:

```bash
npm run replay
```

No install, model account, or database required. The replay recalculates medians from the [recorded samples](scripts/recorded-run.json) and checks them against the report. `npm run overnight` places the same evidence on a **simulated six-hour timeline**, with actual timestamps alongside it. Neither command sends traffic.

## Architecture

```mermaid
flowchart TD
    A[Pin the app commit] --> B[Explorer: discover routes with Tirion]
    B --> C[Soaker: generate and inspect k6 workloads]
    C --> D[Baseliner: measure latency and SQL calls]
    D --> E{Bottleneck found?}
    E -->|No| R[Morning report]
    E -->|Yes| F[Fixer: propose a patch in isolation]
    F --> G[Lint and test the candidate]
    G --> H[Repeat target and control workloads]
    H --> I{Improved without regression?}
    I -->|Retry within budget| F
    I -->|No retries left| R
    I -->|Yes| J[Reporter: prepare fix, workload and evidence]
    J --> R
    J -->|Human approves exact commit| K[GitHub draft PR]
    K --> L[Hosted tests and SonarCloud]
```

The **Explorer** reads source, so the app doesn't need to export a route list. The **Soaker** exercises a read-only GET and the **Baseliner** checks a second route for regressions. The **Fixer** can change application source, not the benchmark. The **Reporter** records the decision even when there's no fix worth publishing.

[Omega Core](src/pipeline/schedule.ts) calculates due slots for the rehearsal workflow. The [live runner](src/pipeline/liveRun.ts) uses its own [checkpoint journal](src/pipeline/liveJournal.ts) and time-zone-aware scheduler. Both use atomic writes and a single-writer lock. Recovery depends on saved results, not on the model remembering what happened.

## Try it locally

The live demo runs against [Sponge Store](https://github.com/skndash96/sponge-demo-app) on your machine. It starts disposable app and database instances, calls Tirion, and runs real k6 traffic. **Publishing is disabled in `npm run demo`.**

<details>
<summary><strong>Live prerequisites</strong></summary>

Use a non-root Linux account with Node.js 22+, npm, Git, Bash, util-linux (`flock`, `setpriv`), PostgreSQL 16 server tools (`initdb`, `postgres`, `pg_ctl`), k6 (tested on 0.57), and Bubblewrap with user namespaces enabled. Put the tools on `PATH` and use a short temporary path such as `/tmp`.

Configure Tirion with model access. Discovery uses the configured Ask model; the fixer requests GPT-6.2 Sol. Live calls may incur provider charges. Use only a trusted checkout and dependencies. No running PostgreSQL service, GitHub token, or production data is required.

</details>

```bash
npm run setup       # Install dependencies, clone the demo app if absent, check tools
npm run doctor      # Recheck local prerequisites without running a benchmark
export CREW_RUN_ID=first-run
npm run demo        # Discover, measure, repair if warranted, and verify
npm run report      # Read the morning report for this run ID
```

Open `runs/live/first-run/morning.json` for the decision. Reuse the ID to resume or choose a new one for fresh measurements. The demo can finish without a patch if the route is healthy or if the evidence is inconclusive.

<details>
<summary><strong>Reproduce the workload or change the experiment</strong></summary>

The recording used demo app commit `37d9559ce7cf29d1e8d110c8b583140d0b3cd1e5` and a saved Tirion inventory for that revision. To reproduce the scenario, point `CREW_APP_DIR` at a separate checkout of that commit. The current default branch may behave differently.

| Setting | Default | Purpose |
|---|---|---|
| `CREW_APP_DIR` | `../sponge-demo-app` | Local repository pinned at HEAD |
| `CREW_RUNS_DIR` | `runs` | Private reports, checkpoints and raw samples |
| `CREW_ROUTE_ID` | First eligible GET with a fixture, then a static GET | Select a discovered target by ID |
| `CREW_INVENTORY_LEDGER` | Fresh discovery | Reuse a trusted completed exploration at the same SHA |
| `CREW_BENCH_VUS` | `2` | Concurrent users, 1–5 |
| `CREW_BENCH_SECONDS` | `3` | Seconds per live segment, 1–300 |
| `CREW_LIVE_SEGMENTS` | `4` | Use 4–10 for sustained slowdown detection |
| `CREW_FIX_ATTEMPTS` | `1` | Maximum repair proposals, up to 3 |

For just a smoke request and one timed baseline, use `npm run benchmark`. This separate diagnostic runs trusted app code directly on loopback, defaults to ten seconds, and saves results under `runs/benchmarks/`.

</details>

<details>
<summary><strong>What qualifies as an improvement?</strong></summary>

The live runner uses fresh clones, small database seeds, a read-only database role and isolated app processes. It measures one target and one control, not every route. SQL timing includes client and pool waits at `db.query`; direct client calls aren't counted.

- Two consecutive segment p95s more than 30% above the first two segments' median signal degradation. Verification then runs twice the number of segments it took to detect it. High query counts can also trigger investigation without a slowdown over time.
- Each comparison needs at least three segments per version, ten requests per segment, and no HTTP or response-check failures. The target p95 must drop by at least 15% and by more than twice the larger median absolute deviation.
- A throughput loss or p95 regression above 10% on either route blocks the candidate, as does sustained degradation during verification. A short local comparison is a review signal, not a guarantee.

</details>

## Kill it. It comes back.

```bash
npm run crash       # Interrupt a real local run during segment two, then resume
npm run recovery    # Exercise recovery with fixtures and a fake GitHub remote
```

The live crash demo checks that the first segment's checkpoint was **reused, not rerun**. The interrupted segment starts again with a fresh process, seed and smoke request. Completed measurements survive; in-memory app state does not.

<details>
<summary><strong>Schedule a night shift</strong></summary>

```bash
export CREW_NIGHTLY_TIME=02:00
export CREW_NIGHTLY_TIMEZONE=UTC
npm run live -- --tick       # Process the most recent due slot once
npm run live -- --nightly    # Check every minute while the process runs
```

Use an IANA time zone for local scheduling. No background service is installed. A stable or published nightly run records its revision so unchanged work can be skipped. `npm start` is a separate rehearsal with simulated performance and fixes; it can still invoke Tirion for discovery.

</details>

<details>
<summary><strong>Review and publish a draft</strong></summary>

Inspect the proposed source in `.step-fix-1.json` (or the accepted retry), `baseline/workload.js`, and `morning.json` under the run directory. Check the destination, paths, and commit. For an approved candidate, keep the same `CREW_RUN_ID`, securely inject `CREW_GITHUB_TOKEN`, and set `CREW_FIX_APPROVAL` to the exact `delivery.approval` value from the report. Then run:

```bash
CREW_PUBLISH=true npm run live -- --run-now
```

The publisher targets `skndash96/sponge-demo-app`, reconciles the draft on retry, and never merges. Verify hosted CI and SonarCloud on the new head separately. A local performance pass is not a quality gate pass. Keep credentials and raw run directories out of Git.

</details>

---

**Find the bottleneck. Test the fix. Bring the evidence.**
