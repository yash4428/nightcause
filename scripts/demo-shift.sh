#!/usr/bin/env bash
# A short shift for recording the demo video. Everything is real (Prometheus, FalkorDB, Tirion, GitHub, SonarQube);
# only two things differ from the night run:
#   - its own folders (state-demo/, runs-demo/, reports-demo/), so takes never mix with the real night's logs
#   - the Watcher checks every 30 s instead of every 120 s, so a fault is caught in about a minute on camera
#
#   bash scripts/demo-shift.sh 101        fresh take, incidents numbered from inc-101 (use a new number per take)
#   bash scripts/demo-shift.sh            restart the current take (the pull-the-plug part); resumes from the journal
set -euo pipefail
cd "$(dirname "$0")/.."

export STATE_DIR=state-demo RUNS_DIR=runs-demo REPORTS_DIR=reports-demo
export WATCH_INTERVAL_SEC="${WATCH_INTERVAL_SEC:-30}"

if [[ -n "${1:-}" ]]; then
  [[ "$1" =~ ^[0-9]+$ ]] || { echo "usage: $0 [first-incident-number]" >&2; exit 2; }
  rm -rf state-demo
  mkdir -p state-demo
  printf '{"nextIncidentNumber":%d,"baselines":{},"silentTicks":{},"seen":[],"incidents":[],"lastSymptomAt":{}}\n' "$1" \
    > state-demo/watcher.json
fi

exec npx tsx src/workflow/night-shift.ts --hours "${HOURS:-0.5}"
