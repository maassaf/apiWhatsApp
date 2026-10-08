#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE="$SCRIPT_DIR/runtime.env"
COMPOSE_FILE="$SCRIPT_DIR/compose.yaml"
STATE_DIR="$SCRIPT_DIR/state"
DEPLOYED_REVISION_FILE="$STATE_DIR/deployed-revision"
PROJECT_MARKER="$STATE_DIR/project-name"

TENANT_NAME="${1:-apiWhatsApp Test}"
TENANT_SLUG="${2:-apiwhatsapp-test}"
KEY_NAME="${3:-vps-test-bootstrap}"

[[ -f "$ENV_FILE" ]] || {
  echo "[test-vps] Missing runtime.env" >&2
  exit 1
}

cd "$REPO_ROOT"
export APP_REVISION="$(git rev-parse HEAD)"
export APP_VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -n 1)"
export APP_SOURCE_URL="https://github.com/netctc/apiWhatsApp"

[[ -f "$DEPLOYED_REVISION_FILE" ]] || {
  echo "[test-vps] Missing deployed revision state; deploy the test environment first" >&2
  exit 1
}
deployed_revision="$(cat "$DEPLOYED_REVISION_FILE")"
[[ "$APP_REVISION" == "$deployed_revision" ]] || {
  echo "[test-vps] Current checkout does not match the deployed test revision" >&2
  exit 1
}

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
project_name="${APIWHATSAPP_TEST_PROJECT:-apiwhatsapp-test}"
[[ -f "$PROJECT_MARKER" ]] || {
  echo "[test-vps] Missing project ownership marker" >&2
  exit 1
}
recorded_project="$(cat "$PROJECT_MARKER")"
[[ "$recorded_project" == "$project_name" ]] || {
  echo "[test-vps] Configured Compose project does not match the recorded apiWhatsApp test project" >&2
  exit 1
}

compose=(docker compose --project-name "$project_name" --env-file "$ENV_FILE" -f "$COMPOSE_FILE")
container_revision="$("${compose[@]}" exec -T api printenv APP_REVISION 2>/dev/null || true)"
[[ "$container_revision" == "$deployed_revision" ]] || {
  echo "[test-vps] Running API revision does not match deployed revision state" >&2
  exit 1
}

"${compose[@]}" run --rm migrate   npm run bootstrap:tenant --   "--name=$TENANT_NAME"   "--slug=$TENANT_SLUG"   "--key-name=$KEY_NAME"
