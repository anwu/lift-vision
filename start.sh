#!/usr/bin/env bash
# Launch Lift Vision (FastAPI CV Backend + Vite Studio UI) on macOS/Linux.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PARENT_DIR="$(dirname "$APP_DIR")"
if [ "$(basename "$PARENT_DIR")" = "apps" ]; then
  REPO_ROOT="$(dirname "$PARENT_DIR")"
else
  REPO_ROOT="$APP_DIR"
fi

# Capture caller environment overrides before loading .env defaults
CALLER_BACKEND_HOST="${LIFT_VISION_BACKEND_HOST-}"
CALLER_BACKEND_PORT="${LIFT_VISION_BACKEND_PORT-}"
CALLER_WEB_HOST="${LIFT_VISION_WEB_HOST-}"
CALLER_WEB_PORT="${LIFT_VISION_WEB_PORT-}"
CALLER_ALLOW_TUNNEL="${LIFT_VISION_ALLOW_TUNNEL_HOSTS-}"

load_dotenv() {
  local env_file="$1"
  [ -f "$env_file" ] || return 0
  while IFS= read -r raw_line || [ -n "$raw_line" ]; do
    local line
    line="$(printf '%s' "$raw_line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [ -z "$line" ] && continue
    case "$line" in \#*) continue ;; esac
    case "$line" in export\ *) line="${line#export }" ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    local key="${line%%=*}"
    local val="${line#*=}"
    key="$(printf '%s' "$key" | sed -e 's/[[:space:]]*$//')"
    val="$(printf '%s' "$val" | sed -e 's/^[[:space:]]*//')"
    if [[ "$val" =~ ^\"(.*)\"$ ]]; then
      val="${BASH_REMATCH[1]}"
    elif [[ "$val" =~ ^\'(.*)\'$ ]]; then
      val="${BASH_REMATCH[1]}"
    else
      val="$(printf '%s' "$val" | sed -e 's/[[:space:]]\+#.*$//' -e 's/[[:space:]]*$//')"
    fi
    export "$key=$val"
  done < "$env_file"
}

if [ "$REPO_ROOT" != "$APP_DIR" ]; then
  load_dotenv "$REPO_ROOT/.env"
fi
load_dotenv "$APP_DIR/.env"

# Re-apply explicit process env overrides
[ -n "$CALLER_BACKEND_HOST" ] && export LIFT_VISION_BACKEND_HOST="$CALLER_BACKEND_HOST"
[ -n "$CALLER_BACKEND_PORT" ] && export LIFT_VISION_BACKEND_PORT="$CALLER_BACKEND_PORT"
[ -n "$CALLER_WEB_HOST" ] && export LIFT_VISION_WEB_HOST="$CALLER_WEB_HOST"
[ -n "$CALLER_WEB_PORT" ] && export LIFT_VISION_WEB_PORT="$CALLER_WEB_PORT"
[ -n "$CALLER_ALLOW_TUNNEL" ] && export LIFT_VISION_ALLOW_TUNNEL_HOSTS="$CALLER_ALLOW_TUNNEL"

for tool in ffmpeg ffprobe; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Error: '$tool' is required on PATH." >&2
    echo "Install FFmpeg: macOS: brew install ffmpeg | Ubuntu/Debian: sudo apt install ffmpeg" >&2
    exit 1
  fi
done

VENV_PY="$APP_DIR/.venv/bin/python"
if [ ! -x "$VENV_PY" ]; then
  echo "Error: Missing Python virtual environment at '$VENV_PY'." >&2
  echo "Run: python3 -m venv .venv && .venv/bin/pip install -r requirements.txt" >&2
  exit 1
fi

WEB_DIR="$APP_DIR/web"
if [ ! -d "$WEB_DIR/node_modules" ]; then
  echo "Error: Missing frontend dependencies in '$WEB_DIR/node_modules'." >&2
  echo "Run: cd web && npm install" >&2
  exit 1
fi

export LIFT_VISION_BACKEND_HOST="${LIFT_VISION_BACKEND_HOST:-127.0.0.1}"
export LIFT_VISION_BACKEND_PORT="${LIFT_VISION_BACKEND_PORT:-8742}"
export LIFT_VISION_WEB_HOST="${LIFT_VISION_WEB_HOST:-127.0.0.1}"
export LIFT_VISION_WEB_PORT="${LIFT_VISION_WEB_PORT:-5175}"
export LIFT_VISION_ALLOW_TUNNEL_HOSTS="${LIFT_VISION_ALLOW_TUNNEL_HOSTS:-false}"

BACKEND_PID=""
cleanup() {
  if [ -n "$BACKEND_PID" ] && kill -0 "$BACKEND_PID" >/dev/null 2>&1; then
    kill "$BACKEND_PID" >/dev/null 2>&1 || true
    wait "$BACKEND_PID" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT INT TERM

echo "Starting Lift Vision CV Backend on http://${LIFT_VISION_BACKEND_HOST}:${LIFT_VISION_BACKEND_PORT} ..."
"$VENV_PY" -m uvicorn backend.server:app \
  --host "$LIFT_VISION_BACKEND_HOST" \
  --port "$LIFT_VISION_BACKEND_PORT" \
  --app-dir "$APP_DIR" &
BACKEND_PID=$!

echo "Starting Lift Vision Studio UI on http://${LIFT_VISION_WEB_HOST}:${LIFT_VISION_WEB_PORT} ..."
cd "$WEB_DIR"
npm run dev -- --host "$LIFT_VISION_WEB_HOST" --port "$LIFT_VISION_WEB_PORT"
