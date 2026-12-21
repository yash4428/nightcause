#!/usr/bin/env bash
# Start or stop the OpenTelemetry Demo plus FalkorDB, with ports pinned by compose.night-shift.yaml.
# Usage: bash docker/stack.sh up|down|ps|compose <docker compose args>
# Uses the same compose files and env files as the demo's own `make start`, plus our overlay.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
if [[ -f "$ROOT/.env" ]]; then
  # shellcheck disable=SC1091
  set -a && . "$ROOT/.env" && set +a
fi
DEMO="$(cd "$ROOT" && cd "${DEMO_REPO_PATH:-../graphhacks/opentelemetry-demo}" && pwd)"

# The demo's proxy listens on ENVOY_PORT (8080 in its .env). A shell variable wins over the .env file,
# so this moves it without editing the demo checkout.
export ENVOY_PORT="${NIGHT_SHIFT_ENVOY_PORT:-8081}"

ENV_FILES=(--env-file "$DEMO/.env")
[[ -f "$DEMO/.env.override" ]] && ENV_FILES+=(--env-file "$DEMO/.env.override")

compose() {
  docker compose --project-directory "$DEMO" "${ENV_FILES[@]}" \
    -f "$DEMO/compose.yaml" -f "$DEMO/compose.full.yaml" -f "$DEMO/compose.observability.yaml" \
    -f "$HERE/compose.night-shift.yaml" "$@"
}

case "${1:-}" in
  up) compose up -d --remove-orphans ;;
  down) compose down ;;
  ps) compose ps --format '{{.Name}}\t{{.Status}}' ;;
  compose)
    shift
    compose "$@"
    ;;
  *)
    echo "usage: $0 up|down|ps" >&2
    exit 2
    ;;
esac
