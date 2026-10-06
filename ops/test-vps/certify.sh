#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE="$SCRIPT_DIR/runtime.env"
COMPOSE_FILE="$SCRIPT_DIR/compose.yaml"

: "${CERTIFICATION_API_KEY:?Export CERTIFICATION_API_KEY with the one-time bootstrap/test tenant key}"

[[ -f "$ENV_FILE" ]] || {
  echo "[test-vps] Missing runtime.env" >&2
  exit 1
}

cd "$REPO_ROOT"
APP_REVISION="$(git rev-parse HEAD)"
APP_VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -n 1)"
export APP_REVISION APP_VERSION
export APP_SOURCE_URL="https://github.com/netctc/apiWhatsApp"

docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE" run --rm   -e CERTIFICATION_CONFIRM_PRODUCTION_LIKE_ENV=true   -e CERTIFICATION_BASE_URL=http://api:3000   -e CERTIFICATION_API_KEY   -e CERTIFICATION_REQUIRE_HTTPS=false   -e "CERTIFICATION_EXPECTED_VERSION=$APP_VERSION"   -e "CERTIFICATION_EXPECTED_REVISION=$APP_REVISION"   -e CERTIFICATION_MAX_OUTBOX_PENDING=0   -e CERTIFICATION_MAX_OUTBOX_DUE=0   -e CERTIFICATION_MAX_OUTBOX_WITH_ERRORS=0   -e CERTIFICATION_MAX_OUTBOX_OLDEST_AGE_SECONDS=60   -e CERTIFICATION_MAX_CLIENT_WEBHOOK_PENDING=0   -e CERTIFICATION_MAX_CLIENT_WEBHOOK_DUE=0   -e CERTIFICATION_MAX_CLIENT_WEBHOOK_FAILED=0   -e CERTIFICATION_MAX_CLIENT_WEBHOOK_OLDEST_AGE_SECONDS=60   migrate npm run certify:production
