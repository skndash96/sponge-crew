# 🧽 Sponge Crew

**Go to sleep with slow APIs. Wake up to a fix you can review.**

Sponge Crew discovers API routes, measures database work under load, and tests a proposed fix against the original code. When the improvement holds, it opens **one draft pull request** with the patch, the k6 workload, and the before-and-after results. You decide whether to merge.

**[Run your first investigation →](#run-your-first-investigation)**

## Replay the last run in 30 seconds

From the repository root, with Node.js 22+ and npm:

```bash
npm run replay
```

No install, credentials, or database needed. Replay prints the measurements saved by your most recent run in `runs/live/` without sending traffic or calling a model. Pass a run ID (`npm run replay <run-id>`) or set `CREW_RUN_ID` to replay a specific run.

> **Example:** In [Sponge Store PR #6](https://github.com/skndash96/sponge-demo-app/pull/6), batching order lookups reduced SQL calls from 42 to 3 per request. Median segment p95 fell from 49.73 ms to 5.75 ms. This was a local test with two virtual users and four three-second segments per version, not a production estimate.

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

**k6 measures performance before the PR. SonarQube Cloud checks code quality after it opens.** In [Sponge Store](https://github.com/skndash96/sponge-demo-app), GitHub Actions runs the tests and sends the code analysis to SonarQube Cloud. Reviewers see the quality gate alongside the test results on the PR. Both passed on [PR #6](https://github.com/skndash96/sponge-demo-app/pull/6). The crew doesn’t use that hosted result to approve or merge changes.

## Run your first investigation

`npm start` investigates a local copy of Sponge Store. With GitHub configured, it automatically opens **one draft PR** if the fix passes verification. Without a token, results stay local.

```bash
npm run setup    # Once: install dependencies, clone the app and check your tools
npm start        # Run the investigation
npm run report   # See the latest results
```

<details>
<summary>What do I need installed?</summary>

Use a non-root Linux account with Node.js 22+, npm, Git, Bash, util-linux, PostgreSQL 16 server tools, k6, Bubblewrap with user namespaces enabled, and Tirion with model access. You don’t need a running database. Run `npm run doctor` to check your tools.

</details>

**Want to keep a run local?** Use `npm start -- --no-publish` even if a token is configured.

<details>
<summary>Connect GitHub</summary>

Set `CREW_GITHUB_TOKEN` through your shell or secret manager with **Contents** and **Pull requests** read/write access to `skndash96/sponge-demo-app`. The crew never merges.

</details>

<details>
<summary>Run daily with cron</summary>

Add this to `crontab -e` for a 2 AM run. Replace the path and make sure cron can access your tools and credentials.

```cron
0 2 * * * cd /path/to/sponge-crew && npm start -- --if-changed
```

Keep the local app checkout current. `--if-changed` skips revisions already processed by a previous `--if-changed` run.

</details>

[Configuration options](.env.example)
