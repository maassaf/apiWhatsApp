#!/usr/bin/env bash
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET="$SCRIPT_DIR/runtime.env"
TEMPLATE="$SCRIPT_DIR/runtime.env.example"

command -v openssl >/dev/null 2>&1 || {
  echo "[test-vps] openssl is required" >&2
  exit 1
}

if [[ -e "$TARGET" && "${1:-}" != "--force" ]]; then
  echo "[test-vps] $TARGET already exists; use --force only if you intentionally want to replace it" >&2
  exit 1
fi

cp "$TEMPLATE" "$TARGET"

replace_blank() {
  local key="$1"
  local value="$2"
  sed -i "s|^${key}=$|${key}=${value}|" "$TARGET"
}

replace_blank POSTGRES_PASSWORD "$(openssl rand -hex 24)"
replace_blank RABBITMQ_DEFAULT_PASS "$(openssl rand -hex 24)"
replace_blank API_KEY_HASH_SECRET "$(openssl rand -hex 32)"
replace_blank META_APP_SECRET "$(openssl rand -hex 32)"
replace_blank META_WEBHOOK_VERIFY_TOKEN "$(openssl rand -hex 24)"
replace_blank METRICS_BEARER_TOKEN "$(openssl rand -hex 32)"
replace_blank CLIENT_WEBHOOK_SECRET_ENCRYPTION_KEY "$(openssl rand -base64 32 | tr -d '\n')"

chmod 600 "$TARGET"

cat <<'EOF'
[test-vps] runtime.env created with fresh internal test secrets.
[test-vps] META_APP_SECRET and META_WEBHOOK_VERIFY_TOKEN are synthetic bootstrap values.
[test-vps] Replace Meta/provider values before certifying real WhatsApp provider traffic.
EOF
