#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"
VERIFY_COMPOSE="$SCRIPT_DIR/compose.verify.yaml"
STATE_DIR="$SCRIPT_DIR/state"

fail() {
  printf '[test-vps-verify] ERROR: %s\n' "$*" >&2
  exit 1
}

for command in git docker df awk timeout sed grep; do
  command -v "$command" >/dev/null 2>&1 || fail "$command is required"
done
docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 is required"
[[ -r /proc/meminfo ]] || fail "/proc/meminfo is required"

cd "$REPO_ROOT"
[[ -z "$(git status --porcelain)" ]] || fail "Repository must be clean before candidate verification"
APP_REVISION="$(git rev-parse HEAD)"
[[ "$APP_REVISION" =~ ^[0-9a-f]{40}$ ]] || fail "Expected an exact lowercase 40-character Git revision"
APP_VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -n 1)"
[[ -n "$APP_VERSION" ]] || fail "Could not read package version"
APP_SOURCE_URL="https://github.com/netctc/apiWhatsApp"

min_disk_mb="${TEST_VPS_VERIFY_MIN_FREE_DISK_MB:-6144}"
min_memory_mb="${TEST_VPS_VERIFY_MIN_AVAILABLE_MEMORY_MB:-3072}"
[[ "$min_disk_mb" =~ ^[0-9]+$ ]] || fail "TEST_VPS_VERIFY_MIN_FREE_DISK_MB must be a non-negative integer"
[[ "$min_memory_mb" =~ ^[0-9]+$ ]] || fail "TEST_VPS_VERIFY_MIN_AVAILABLE_MEMORY_MB must be a non-negative integer"

free_disk_mb="$(df -Pk "$REPO_ROOT" | awk 'NR==2 {print int($4/1024)}')"
available_memory_mb="$(awk '/^MemAvailable:/ {print int($2/1024)}' /proc/meminfo)"
(( free_disk_mb >= min_disk_mb )) || fail "Free disk ${free_disk_mb}MB is below verification requirement ${min_disk_mb}MB"
(( available_memory_mb >= min_memory_mb )) || fail "Available memory ${available_memory_mb}MB is below verification requirement ${min_memory_mb}MB"

mkdir -p "$STATE_DIR"
rm -f "$STATE_DIR/verified-revision" "$STATE_DIR/verified-version"

VERIFY_PROJECT="${APIWHATSAPP_VERIFY_PROJECT:-apiwhatsapp-test-verify-${APP_REVISION:0:12}}"
VERIFY_BUILD_IMAGE="apiwhatsapp-verify-build:${APP_REVISION}"
VERIFY_RUNTIME_AUDIT_IMAGE="apiwhatsapp-verify-runtime-audit:${APP_REVISION}"
VERIFY_FULL_AUDIT_IMAGE="apiwhatsapp-verify-full-audit:${APP_REVISION}"
RUNTIME_IMAGE="apiwhatsapp-test:${APP_REVISION}"
export VERIFY_BUILD_IMAGE
verified=0

compose=(docker compose --project-name "$VERIFY_PROJECT" -f "$VERIFY_COMPOSE")

cleanup() {
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  docker image rm "$VERIFY_RUNTIME_AUDIT_IMAGE" "$VERIFY_FULL_AUDIT_IMAGE" "$VERIFY_BUILD_IMAGE" >/dev/null 2>&1 || true
  if [[ "$verified" != "1" ]]; then
    docker image rm "$RUNTIME_IMAGE" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# Remove only a stale verifier project from a prior interrupted run.
"${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true

printf '[test-vps-verify] revision=%s version=%s\n' "$APP_REVISION" "$APP_VERSION"
printf '[test-vps-verify] gate=build image=%s\n' "$VERIFY_BUILD_IMAGE"
docker build --pull --target build --tag "$VERIFY_BUILD_IMAGE" "$REPO_ROOT"

printf '[test-vps-verify] gate=lint-unit\n'
docker run --rm --network none --env NODE_ENV=test "$VERIFY_BUILD_IMAGE"   sh -lc 'npm run lint && npm test'

printf '[test-vps-verify] gate=runtime-security\n'
docker build --pull --tag "$VERIFY_RUNTIME_AUDIT_IMAGE" -f - "$REPO_ROOT" <<'DOCKERFILE'
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=peer --omit=optional --ignore-scripts
COPY scripts ./scripts
RUN npm run audit:prod
DOCKERFILE

printf '[test-vps-verify] gate=dependency-security\n'
docker build --pull --tag "$VERIFY_FULL_AUDIT_IMAGE" -f - "$REPO_ROOT" <<'DOCKERFILE'
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN node --test scripts/test/dependency-audit.test.mjs
RUN npm ci --include=dev --include=peer --include=optional --ignore-scripts
RUN node --test scripts/test/prisma-dependency-compatibility.test.mjs
RUN node scripts/audit-full.mjs
DOCKERFILE

printf '[test-vps-verify] gate=integration\n'
"${compose[@]}" config --quiet
"${compose[@]}" up -d postgres redis rabbitmq
"${compose[@]}" run --rm verify

printf '[test-vps-verify] gate=production-image\n'
docker build --pull   --build-arg "APP_VERSION=$APP_VERSION"   --build-arg "APP_REVISION=$APP_REVISION"   --build-arg "APP_SOURCE_URL=$APP_SOURCE_URL"   --tag "$RUNTIME_IMAGE"   "$REPO_ROOT"

"$REPO_ROOT/scripts/docker-production-config-smoke.sh"   "$RUNTIME_IMAGE"   "$APP_VERSION"   "$APP_REVISION"   "$APP_SOURCE_URL"

final_revision="$(git rev-parse HEAD)"
[[ "$final_revision" == "$APP_REVISION" ]] || fail "Repository HEAD changed during candidate verification"
[[ -z "$(git status --porcelain)" ]] || fail "Repository became dirty during candidate verification"

printf '%s\n' "$APP_REVISION" > "$STATE_DIR/verified-revision"
printf '%s\n' "$APP_VERSION" > "$STATE_DIR/verified-version"
verified=1

printf '[test-vps-verify] PASS revision=%s runtime_image=%s\n' "$APP_REVISION" "$RUNTIME_IMAGE"
