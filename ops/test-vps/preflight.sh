#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
ENV_FILE="$SCRIPT_DIR/runtime.env"
COMPOSE_FILE="$SCRIPT_DIR/compose.yaml"
STATE_DIR="$SCRIPT_DIR/state"
PROJECT_MARKER="$STATE_DIR/project-name"

fail() {
  printf '[test-vps-preflight] ERROR: %s\n' "$*" >&2
  exit 1
}

command -v git >/dev/null 2>&1 || fail "git is required"
command -v docker >/dev/null 2>&1 || fail "docker is required"
command -v df >/dev/null 2>&1 || fail "df is required"
command -v ss >/dev/null 2>&1 || fail "ss (iproute2) is required"
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required"
[[ -r /proc/meminfo ]] || fail "/proc/meminfo is required"
[[ -f "$ENV_FILE" ]] || fail "Missing runtime.env"

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

APP_REVISION="$(git -C "$REPO_ROOT" rev-parse HEAD)"
APP_VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO_ROOT/package.json" | head -n 1)"
APP_SOURCE_URL="https://github.com/netctc/apiWhatsApp"
export APP_REVISION APP_VERSION APP_SOURCE_URL

min_disk_mb="${TEST_VPS_MIN_FREE_DISK_MB:-4096}"
min_memory_mb="${TEST_VPS_MIN_AVAILABLE_MEMORY_MB:-2048}"
[[ "$min_disk_mb" =~ ^[0-9]+$ ]] || fail "TEST_VPS_MIN_FREE_DISK_MB must be a non-negative integer"
[[ "$min_memory_mb" =~ ^[0-9]+$ ]] || fail "TEST_VPS_MIN_AVAILABLE_MEMORY_MB must be a non-negative integer"

free_disk_mb="$(df -Pk "$REPO_ROOT" | awk 'NR==2 {print int($4/1024)}')"
available_memory_mb="$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)"
[[ -n "$free_disk_mb" ]] || fail "Unable to determine free disk"
[[ -n "$available_memory_mb" ]] || fail "Unable to determine available memory"

(( free_disk_mb >= min_disk_mb )) || fail "Free disk ${free_disk_mb}MB is below required ${min_disk_mb}MB"
(( available_memory_mb >= min_memory_mb )) || fail "Available memory ${available_memory_mb}MB is below required ${min_memory_mb}MB"

project_name="${APIWHATSAPP_TEST_PROJECT:-apiwhatsapp-test}"
[[ "$project_name" =~ ^[a-z0-9][a-z0-9_.-]*$ ]] || fail "APIWHATSAPP_TEST_PROJECT contains unsupported characters"

compose=(docker compose --project-name "$project_name" --env-file "$ENV_FILE" -f "$COMPOSE_FILE")
existing_project_containers="$("${compose[@]}" ps --all -q 2>/dev/null || true)"
existing_project_resources=""
for resource in   "${project_name}_postgres_data"   "${project_name}_redis_data"   "${project_name}_rabbitmq_data"; do
  if docker volume inspect "$resource" >/dev/null 2>&1; then
    existing_project_resources="$existing_project_resources volume:$resource"
  fi
done
if docker network inspect "${project_name}_default" >/dev/null 2>&1; then
  existing_project_resources="$existing_project_resources network:${project_name}_default"
fi

if [[ -f "$PROJECT_MARKER" ]]; then
  recorded_project="$(cat "$PROJECT_MARKER")"
  [[ "$recorded_project" == "$project_name" ]] || fail "Configured Compose project does not match the recorded apiWhatsApp test project"
elif [[ -n "$existing_project_containers" || -n "$existing_project_resources" ]]; then
  fail "Compose project $project_name already has containers/volumes/network without an apiWhatsApp test ownership marker"
fi

allow_non_loopback_bind="${TEST_VPS_ALLOW_NON_LOOPBACK_BIND:-false}"
[[ "$allow_non_loopback_bind" == "true" || "$allow_non_loopback_bind" == "false" ]]   || fail "TEST_VPS_ALLOW_NON_LOOPBACK_BIND must be true or false"

if [[ "$allow_non_loopback_bind" != "true" ]]; then
  [[ "${API_BIND_ADDRESS:-127.0.0.1}" == "127.0.0.1" ]]     || fail "API_BIND_ADDRESS must remain 127.0.0.1 unless non-loopback binding is explicitly allowed"
  [[ "${RABBITMQ_MANAGEMENT_BIND_ADDRESS:-127.0.0.1}" == "127.0.0.1" ]]     || fail "RABBITMQ_MANAGEMENT_BIND_ADDRESS must remain 127.0.0.1 unless non-loopback binding is explicitly allowed"
fi

for port in "${API_PORT:-4310}" "${RABBITMQ_MANAGEMENT_PORT:-15682}"; do
  [[ "$port" =~ ^[0-9]+$ ]] || fail "Configured host ports must be numeric"
  (( port >= 1 && port <= 65535 )) || fail "Configured host ports must be between 1 and 65535"
done

if [[ -z "$existing_project_containers" ]]; then
  for port in "${API_PORT:-4310}" "${RABBITMQ_MANAGEMENT_PORT:-15682}"; do
    if ss -ltnH "( sport = :$port )" 2>/dev/null | grep -q .; then
      fail "Host TCP port $port is already in use"
    fi
  done
fi

printf '[test-vps-preflight] PASS disk_free_mb=%s memory_available_mb=%s\n'   "$free_disk_mb" "$available_memory_mb"
printf '[test-vps-preflight] docker usage snapshot:\n'
docker system df || true
