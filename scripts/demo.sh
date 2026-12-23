#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
app=${CREW_APP_DIR:-../sponge-demo-app}
# Never grant a live demo permission to write to GitHub, even if exported globally.
unset CREW_GITHUB_TOKEN CREW_SCRIPT_APPROVAL CREW_FIX_APPROVAL SONAR_TOKEN
export CREW_PUBLISH=false
if command -v pg_config >/dev/null; then
  export PATH="$PATH:$(pg_config --bindir)"
fi
case ${1:-help} in
  setup)
    npm ci
    if [[ ! -e $app ]]; then
      git clone -- https://github.com/skndash96/sponge-demo-app.git "$app"
    fi
    bash scripts/demo.sh doctor ;;
  doctor)
    missing=0
    for name in git node npm flock setpriv initdb pg_ctl postgres k6 tirion bwrap; do
      command -v "$name" || { printf 'Missing: %s\n' "$name"; missing=1; }
    done
    [[ $(id -u) != 0 ]] || { echo 'Use a non-root account'; missing=1; }
    git -C "$app" rev-parse HEAD || missing=1
    node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' || { echo 'Node 22+ required'; missing=1; }
    [[ -d node_modules/tsx ]] || { echo 'Run npm ci'; missing=1; }
    if [[ $missing == 0 ]]; then
      bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind-try /lib64 /lib64 /usr/bin/true
      echo 'Local tools ready. Live mode also needs a configured Tirion provider.'
    fi
    exit "$missing" ;;
  live)
    bash scripts/demo.sh doctor
    exec node --import tsx scripts/live.ts --run-now ;;
  replay) exec node scripts/replay.mjs ;;
  overnight) exec node scripts/replay.mjs --overnight ;;
  crash)
    bash scripts/demo.sh doctor
    exec node --import tsx scripts/recover-live.ts ;;
  recovery)
    npm run crash-test
    exec node_modules/.bin/vitest run test/liveJournal.test.ts ;;
  report)
    : "${CREW_RUN_ID:?Set CREW_RUN_ID to the run ID printed at startup}"
    [[ $CREW_RUN_ID =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || exit 1
    cat "${CREW_RUNS_DIR:-runs}/live/$CREW_RUN_ID/morning.json" ;;
  *) echo 'Usage: bash scripts/demo.sh setup|doctor|live|replay|overnight|recovery|crash|report'; exit 1 ;;
esac
