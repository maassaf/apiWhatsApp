#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE="$SCRIPT_DIR/runtime.env"
COMPOSE_FILE="$SCRIPT_DIR/compose.yaml"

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
export APP_SOURCE_URL="$(git remote get-url origin 2>/dev/null || true)"

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm migrate   npm run bootstrap:tenant --   "--name=$TENANT_NAME"   "--slug=$TENANT_SLUG"   "--key-name=$KEY_NAME"
