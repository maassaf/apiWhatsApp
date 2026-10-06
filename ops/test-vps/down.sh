#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yaml"
ENV_FILE="$SCRIPT_DIR/runtime.env"

[[ -f "$ENV_FILE" ]] || {
  echo "[test-vps] Missing runtime.env" >&2
  exit 1
}

compose=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

if [[ "${1:-}" == "--destroy-data" ]]; then
  echo "[test-vps] WARNING: destroying test containers AND persistent test volumes"
  "${compose[@]}" down --remove-orphans --volumes
else
  echo "[test-vps] stopping/removing test containers; persistent volumes are preserved"
  "${compose[@]}" down --remove-orphans
fi
