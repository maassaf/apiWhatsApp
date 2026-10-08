#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yaml"
ENV_FILE="$SCRIPT_DIR/runtime.env"
STATE_DIR="$SCRIPT_DIR/state"
PROJECT_MARKER="$STATE_DIR/project-name"

[[ -f "$ENV_FILE" ]] || {
  echo "[test-vps] Missing runtime.env" >&2
  exit 1
}

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

project_name="${APIWHATSAPP_TEST_PROJECT:-apiwhatsapp-test}"
[[ -f "$PROJECT_MARKER" ]] || {
  echo "[test-vps] Missing project ownership marker; refusing to operate on Compose project $project_name" >&2
  exit 1
}
recorded_project="$(cat "$PROJECT_MARKER")"
[[ "$recorded_project" == "$project_name" ]] || {
  echo "[test-vps] Configured Compose project does not match the recorded apiWhatsApp test project" >&2
  exit 1
}

compose=(docker compose --project-name "$project_name" --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

if [[ "${1:-}" == "--destroy-data" ]]; then
  echo "[test-vps] WARNING: destroying test containers AND persistent test volumes"
  "${compose[@]}" down --remove-orphans --volumes
else
  echo "[test-vps] stopping/removing test containers; persistent volumes are preserved"
  "${compose[@]}" down --remove-orphans
fi
