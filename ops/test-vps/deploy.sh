#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yaml"
ENV_FILE="$SCRIPT_DIR/runtime.env"
STATE_DIR="$SCRIPT_DIR/state"
PROJECT_MARKER="$STATE_DIR/project-name"

fail() {
  printf '[test-vps] ERROR: %s\n' "$*" >&2
  exit 1
}

command -v git >/dev/null 2>&1 || fail "git is required"
command -v docker >/dev/null 2>&1 || fail "docker is required"
command -v curl >/dev/null 2>&1 || fail "curl is required"
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required"

[[ -f "$ENV_FILE" ]] || fail "Missing $ENV_FILE. Copy runtime.env.example and fill required secrets."

cd "$REPO_ROOT"
[[ -z "$(git status --porcelain)" ]] || fail "Repository must be clean before test deployment"
APP_REVISION="$(git rev-parse HEAD)"
[[ "$APP_REVISION" =~ ^[0-9a-f]{40}$ ]] || fail "Expected an exact lowercase 40-character Git revision"
APP_VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -n 1)"
[[ -n "$APP_VERSION" ]] || fail "Could not read package version"
APP_SOURCE_URL="https://github.com/netctc/apiWhatsApp"

export APP_REVISION APP_VERSION APP_SOURCE_URL
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${POSTGRES_PASSWORD:?POSTGRES_PASSWORD must be set in runtime.env}"
: "${RABBITMQ_DEFAULT_PASS:?RABBITMQ_DEFAULT_PASS must be set in runtime.env}"
: "${API_KEY_HASH_SECRET:?API_KEY_HASH_SECRET must be set in runtime.env}"
: "${META_APP_SECRET:?META_APP_SECRET must be set in runtime.env}"
: "${META_WEBHOOK_VERIFY_TOKEN:?META_WEBHOOK_VERIFY_TOKEN must be set in runtime.env}"
: "${METRICS_BEARER_TOKEN:?METRICS_BEARER_TOKEN must be set in runtime.env}"
: "${CLIENT_WEBHOOK_SECRET_ENCRYPTION_KEY:?CLIENT_WEBHOOK_SECRET_ENCRYPTION_KEY must be set in runtime.env}"

chmod 600 "$ENV_FILE"
mkdir -p "$STATE_DIR"

"$SCRIPT_DIR/preflight.sh"

printf '[test-vps] verifying exact candidate before persistent test startup\n'
"$SCRIPT_DIR/verify-candidate.sh"
post_verify_revision="$(git rev-parse HEAD)"
[[ "$post_verify_revision" == "$APP_REVISION" ]] || fail "Repository HEAD changed after candidate verification"
[[ -z "$(git status --porcelain)" ]] || fail "Repository became dirty after candidate verification"
verified_revision="$(cat "$STATE_DIR/verified-revision")"
[[ "$verified_revision" == "$APP_REVISION" ]] || fail "verified candidate revision does not match deployment revision"

project_name="${APIWHATSAPP_TEST_PROJECT:-apiwhatsapp-test}"
if [[ -f "$PROJECT_MARKER" ]]; then
  recorded_project="$(cat "$PROJECT_MARKER")"
  [[ "$recorded_project" == "$project_name" ]] || fail "Configured Compose project does not match the recorded apiWhatsApp test project"
else
  printf '%s\n' "$project_name" > "$PROJECT_MARKER"
fi

compose=(docker compose --project-name "$project_name" --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

printf '[test-vps] revision=%s version=%s\n' "$APP_REVISION" "$APP_VERSION"
"${compose[@]}" config --quiet

printf '[test-vps] building migration image; runtime image was already built and certified by candidate verification\n'
"${compose[@]}" build --pull migrate

printf '[test-vps] starting dependencies\n'
"${compose[@]}" up -d postgres redis rabbitmq

printf '[test-vps] applying production migrations\n'
"${compose[@]}" run --rm migrate

printf '[test-vps] starting API and worker\n'
"${compose[@]}" up -d api worker

API_BIND_ADDRESS="${API_BIND_ADDRESS:-127.0.0.1}"
API_PORT="${API_PORT:-4310}"
BASE_URL="http://${API_BIND_ADDRESS}:${API_PORT}"

deadline=$((SECONDS + 120))
until live="$(curl --silent --show-error --fail --max-time 5 "$BASE_URL/api/health/live" 2>/dev/null)"   && printf '%s' "$live" | grep -F "\"status\":\"ok\"" >/dev/null   && printf '%s' "$live" | grep -F "$APP_REVISION" >/dev/null; do
  (( SECONDS < deadline )) || {
    "${compose[@]}" ps >&2 || true
    "${compose[@]}" logs --tail=100 api worker >&2 || true
    fail "liveness/revision check did not pass"
  }
  sleep 2
done

until ready="$(curl --silent --show-error --fail --max-time 5 "$BASE_URL/api/health/ready" 2>/dev/null)"   && printf '%s' "$ready" | grep -F "\"status\":\"ready\"" >/dev/null; do
  (( SECONDS < deadline )) || {
    "${compose[@]}" ps >&2 || true
    "${compose[@]}" logs --tail=100 api worker >&2 || true
    fail "readiness check did not pass"
  }
  sleep 2
done

container_revision="$("${compose[@]}" exec -T api printenv APP_REVISION)"
[[ "$container_revision" == "$APP_REVISION" ]] || fail "container revision does not match source revision"

printf '%s\n' "$APP_REVISION" > "$STATE_DIR/deployed-revision"
printf '%s\n' "$APP_VERSION" > "$STATE_DIR/deployed-version"
"${compose[@]}" ps

printf '[test-vps] PASS revision=%s api=%s\n' "$APP_REVISION" "$BASE_URL"
