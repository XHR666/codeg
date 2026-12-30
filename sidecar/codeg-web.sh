#!/usr/bin/env bash
set -euo pipefail

# ============================================================================
# Codeg 3-Process Supervisor (Option ⑥ Architecture)
#   1. codeg-server  (Rust Core)             -> 127.0.0.1:13088
#   2. codeg-plugins (Node 24 Microservice)  -> 127.0.0.1:13089 (0.2s zero-drop reload)
#   3. codeg-gateway (Go 1.24 Edge Security) -> :3088 (127.0.0.1 or 0.0.0.0 via gateway-config.json)
# ============================================================================

BIN="${CODEG_SERVER_BIN:-/usr/local/bin/codeg-server}"
GATEWAY_BIN="${CODEG_GATEWAY_BIN:-/usr/local/bin/codeg-gateway}"
NODE_BIN="${CODEG_NODE_BIN:-/opt/node/bin/node}"
PLUGINS_SCRIPT="${CODEG_PLUGINS_SCRIPT:-/usr/local/share/codeg/sidecar/server.mjs}"

HOST="${CODEG_HOST:-127.0.0.1}"
PORT="${CODEG_PORT:-3088}"
INTERNAL_PORT="${CODEG_INTERNAL_PORT:-13088}"
PLUGINS_PORT="${CODEG_PLUGINS_PORT:-13089}"
STATIC_DIR="${CODEG_STATIC_DIR:-/usr/local/share/codeg/web}"
DATA_DIR="${CODEG_DATA_DIR:-${HOME}/.local/share/codeg}"

GATEWAY_PID_FILE="${DATA_DIR}/codeg-gateway.pid"
PLUGINS_PID_FILE="${DATA_DIR}/codeg-plugins.pid"
SERVER_PID_FILE="${DATA_DIR}/codeg-server.pid"
WATCHDOG_PID_FILE="${DATA_DIR}/codeg-watchdog.pid"
LEGACY_PID_FILE="${DATA_DIR}/codeg-web.pid"

LOG_FILE="${DATA_DIR}/codeg-web.log"
PLUGINS_LOG_FILE="${DATA_DIR}/codeg-plugins.log"
GATEWAY_LOG_FILE="${DATA_DIR}/codeg-gateway.log"
WATCHDOG_LOG_FILE="${DATA_DIR}/codeg-watchdog.log"
CONF_FILE="${DATA_DIR}/codeg-web.env"
LOG_MAX_BYTES="${CODEG_LOG_MAX_BYTES:-5242880}" # 5 MiB
LOG_RETENTION_DAYS="${CODEG_LOG_RETENTION_DAYS:-7}"

if [ -f "$CONF_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  source "$CONF_FILE"
  set +a
  HOST="${CODEG_HOST:-$HOST}"
  PORT="${CODEG_PORT:-$PORT}"
  INTERNAL_PORT="${CODEG_INTERNAL_PORT:-$INTERNAL_PORT}"
  PLUGINS_PORT="${CODEG_PLUGINS_PORT:-$PLUGINS_PORT}"
  STATIC_DIR="${CODEG_STATIC_DIR:-$STATIC_DIR}"
fi

# Ensure local CLI agents & tools are on PATH
export PATH="/opt/node/bin:/usr/local/bin:/usr/local/go/bin:${HOME}/.local/bin:${HOME}/.opencode/bin:${HOME}/.npm-global/bin:${HOME}/.cargo/bin:${HOME}/.qoder/entry:${PATH}"

if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi

is_pid_comm() {
  local pid="$1"
  local want="$2"
  [ -n "$pid" ] || return 1
  if [ "$want" = "codeg-plugins" ] || [ "$want" = "codeg-sidecar" ]; then
    [ -r "/proc/${pid}/cmdline" ] && tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null | grep -q "sidecar/server.mjs"
    return $?
  fi
  if [ "$want" = "codeg-watchdog" ]; then
    [ -r "/proc/${pid}/cmdline" ] && tr '\0' ' ' < "/proc/${pid}/cmdline" 2>/dev/null | grep -q "watchdog-loop"
    return $?
  fi
  [ -r "/proc/${pid}/comm" ] && [ "$(cat "/proc/${pid}/comm" 2>/dev/null)" = "$want" ]
}

rotate_log_if_needed() {
  local f="$1"
  [ -f "$f" ] || return 0
  local sz
  sz="$(stat -c %s "$f" 2>/dev/null || echo 0)"
  if [ "${sz:-0}" -ge "$LOG_MAX_BYTES" ]; then
    mv -f "$f" "${f}.1" 2>/dev/null || true
    : > "$f"
    chmod 600 "$f" 2>/dev/null || true
  fi
}

rotate_and_prune_logs() {
  rotate_log_if_needed "$LOG_FILE"
  rotate_log_if_needed "$PLUGINS_LOG_FILE"
  rotate_log_if_needed "$GATEWAY_LOG_FILE"
  rotate_log_if_needed "$WATCHDOG_LOG_FILE"
  if [ -d "${DATA_DIR}/logs" ]; then
    find "${DATA_DIR}/logs" -maxdepth 1 -type f -name 'codeg-server.*.log' -mtime "+${LOG_RETENTION_DAYS}" -delete 2>/dev/null || true
  fi
}

read_pid_file() {
  local f="$1"
  if [ -f "$f" ]; then
    tr -d '[:space:]' < "$f" 2>/dev/null || true
  fi
}

port_in_use() {
  local check_host="$1"
  local check_port="$2"
  python3 - "$check_host" "$check_port" <<'PY'
import socket, sys
host = "127.0.0.1" if sys.argv[1] in ("0.0.0.0", "::", "") else sys.argv[1]
port = int(sys.argv[2])
s = socket.socket()
s.settimeout(0.5)
rc = s.connect_ex((host, port))
s.close()
sys.exit(0 if rc == 0 else 1)
PY
}

stop_one() {
  local label="$1"
  local pid_file="$2"
  local comm="$3"
  local pid
  pid="$(read_pid_file "$pid_file")"
  if [ -z "$pid" ]; then
    rm -f "$pid_file"
    return 0
  fi
  if ! is_pid_comm "$pid" "$comm"; then
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$pid_file"
    fi
    return 0
  fi
  echo "Stopping ${label} (PID=${pid})..."
  kill -TERM "$pid" 2>/dev/null || true
  local i
  for i in $(seq 1 30); do
    if ! is_pid_comm "$pid" "$comm"; then
      rm -f "$pid_file"
      echo "Stopped ${label} (PID=${pid})."
      return 0
    fi
    sleep 0.2
  done
  echo "${label} PID=${pid} did not stop gracefully; sending SIGKILL..."
  kill -KILL "$pid" 2>/dev/null || true
  rm -f "$pid_file"
}

start_server_backend() {
  local spid
  spid="$(read_pid_file "$SERVER_PID_FILE")"
  if is_pid_comm "$spid" "codeg-server"; then
    echo "codeg-server already running (PID=${spid}) at http://127.0.0.1:${INTERNAL_PORT}"
    return 0
  fi
  rm -f "$SERVER_PID_FILE"

  if port_in_use "127.0.0.1" "$INTERNAL_PORT"; then
    echo "ERROR: internal port 127.0.0.1:${INTERNAL_PORT} already occupied." >&2
    return 1
  fi
  if [ ! -x "$BIN" ]; then
    echo "ERROR: $BIN not found or not executable." >&2
    return 1
  fi
  if [ ! -d "$STATIC_DIR" ]; then
    echo "ERROR: CODEG_STATIC_DIR=$STATIC_DIR not found." >&2
    return 1
  fi

  CODEG_HOST="127.0.0.1" \
  CODEG_PORT="$INTERNAL_PORT" \
  CODEG_STATIC_DIR="$STATIC_DIR" \
  CODEG_DATA_DIR="$DATA_DIR" \
  setsid "$BIN" >> "$LOG_FILE" 2>&1 < /dev/null &
  local new_pid=$!
  echo "$new_pid" > "$SERVER_PID_FILE"

  local i
  for i in $(seq 1 40); do
    if ! kill -0 "$new_pid" 2>/dev/null; then
      echo "ERROR: codeg-server (PID=${new_pid}) exited early. Check $LOG_FILE" >&2
      rm -f "$SERVER_PID_FILE"
      return 1
    fi
    if port_in_use "127.0.0.1" "$INTERNAL_PORT" && is_pid_comm "$new_pid" "codeg-server"; then
      echo "Started codeg-server (PID=${new_pid}) at http://127.0.0.1:${INTERNAL_PORT}"
      return 0
    fi
    sleep 0.25
  done
  echo "WARN: codeg-server (PID=${new_pid}) not listening on ${INTERNAL_PORT} within 10s." >&2
  return 1
}

start_plugins_service() {
  local ppid
  ppid="$(read_pid_file "$PLUGINS_PID_FILE")"
  if is_pid_comm "$ppid" "codeg-plugins"; then
    echo "codeg-plugins already running (PID=${ppid}) at http://127.0.0.1:${PLUGINS_PORT}"
    return 0
  fi
  rm -f "$PLUGINS_PID_FILE"

  if port_in_use "127.0.0.1" "$PLUGINS_PORT"; then
    echo "ERROR: plugins port 127.0.0.1:${PLUGINS_PORT} already occupied." >&2
    return 1
  fi
  if [ ! -x "$NODE_BIN" ] || [ ! -f "$PLUGINS_SCRIPT" ]; then
    echo "ERROR: Node (${NODE_BIN}) or plugins script (${PLUGINS_SCRIPT}) missing." >&2
    return 1
  fi

  CODEG_PLUGINS_HOST="127.0.0.1" \
  CODEG_PLUGINS_PORT="$PLUGINS_PORT" \
  CODEG_PUBLIC_PORT="$PORT" \
  CODEG_UPSTREAM_HOST="127.0.0.1" \
  CODEG_UPSTREAM_PORT="$INTERNAL_PORT" \
  CODEG_DATA_DIR="$DATA_DIR" \
  setsid "$NODE_BIN" "$PLUGINS_SCRIPT" >> "$PLUGINS_LOG_FILE" 2>&1 < /dev/null &
  local new_pid=$!
  echo "$new_pid" > "$PLUGINS_PID_FILE"

  local i
  for i in $(seq 1 40); do
    if ! kill -0 "$new_pid" 2>/dev/null; then
      echo "ERROR: codeg-plugins (PID=${new_pid}) exited early. Check $PLUGINS_LOG_FILE" >&2
      rm -f "$PLUGINS_PID_FILE"
      return 1
    fi
    if port_in_use "127.0.0.1" "$PLUGINS_PORT" && is_pid_comm "$new_pid" "codeg-plugins"; then
      echo "Started codeg-plugins (PID=${new_pid}) at http://127.0.0.1:${PLUGINS_PORT}"
      return 0
    fi
    sleep 0.2
  done
  echo "WARN: codeg-plugins (PID=${new_pid}) not listening on ${PLUGINS_PORT} within 8s." >&2
  return 1
}

start_gateway_edge() {
  local gpid
  gpid="$(read_pid_file "$GATEWAY_PID_FILE")"
  if is_pid_comm "$gpid" "codeg-gateway"; then
    echo "codeg-gateway already running (PID=${gpid}) on :${PORT}"
    return 0
  fi
  rm -f "$GATEWAY_PID_FILE"

  if port_in_use "127.0.0.1" "$PORT"; then
    echo "ERROR: public port :${PORT} is already occupied by another process." >&2
    return 1
  fi
  if [ ! -x "$GATEWAY_BIN" ]; then
    echo "ERROR: $GATEWAY_BIN not found or not executable." >&2
    return 1
  fi

  CODEG_PUBLIC_HOST="$HOST" \
  CODEG_PUBLIC_PORT="$PORT" \
  CODEG_UPSTREAM_HOST="127.0.0.1" \
  CODEG_UPSTREAM_PORT="$INTERNAL_PORT" \
  CODEG_PLUGINS_HOST="127.0.0.1" \
  CODEG_PLUGINS_PORT="$PLUGINS_PORT" \
  CODEG_DATA_DIR="$DATA_DIR" \
  CODEG_ENABLE_TLS="${CODEG_ENABLE_TLS:-}" \
  CODEG_TLS_PORT="${CODEG_TLS_PORT:-}" \
  CODEG_TLS_CERT="${CODEG_TLS_CERT:-}" \
  CODEG_TLS_KEY="${CODEG_TLS_KEY:-}" \
  CODEG_TLS_DEDICATED="${CODEG_TLS_DEDICATED:-}" \
  setsid "$GATEWAY_BIN" >> "$GATEWAY_LOG_FILE" 2>&1 < /dev/null &
  local new_pid=$!
  echo "$new_pid" > "$GATEWAY_PID_FILE"

  local i
  for i in $(seq 1 40); do
    if ! kill -0 "$new_pid" 2>/dev/null; then
      echo "ERROR: codeg-gateway (PID=${new_pid}) exited early. Check $GATEWAY_LOG_FILE" >&2
      rm -f "$GATEWAY_PID_FILE"
      return 1
    fi
    if port_in_use "127.0.0.1" "$PORT" && is_pid_comm "$new_pid" "codeg-gateway"; then
      echo "Started codeg-gateway (PID=${new_pid}) on :${PORT} -> core :${INTERNAL_PORT}, plugins :${PLUGINS_PORT}"
      return 0
    fi
    sleep 0.15
  done
  echo "WARN: codeg-gateway (PID=${new_pid}) not listening on :${PORT} within 6s." >&2
  return 1
}

cleanup_legacy() {
  local lpid
  lpid="$(read_pid_file "$LEGACY_PID_FILE")"
  if [ -n "$lpid" ]; then
    if is_pid_comm "$lpid" "codeg-sidecar"; then
      stop_one "legacy codeg-sidecar" "$LEGACY_PID_FILE" "codeg-sidecar"
    elif is_pid_comm "$lpid" "codeg-server"; then
      stop_one "legacy codeg-server" "$LEGACY_PID_FILE" "codeg-server"
    else
      rm -f "$LEGACY_PID_FILE"
    fi
  fi
}

cmd_start() {
  mkdir -p "$DATA_DIR"
  chmod 700 "$DATA_DIR" 2>/dev/null || true
  rotate_and_prune_logs
  touch "$LOG_FILE" "$PLUGINS_LOG_FILE" "$GATEWAY_LOG_FILE"
  chmod 600 "$LOG_FILE" "$PLUGINS_LOG_FILE" "$GATEWAY_LOG_FILE" 2>/dev/null || true

  cleanup_legacy
  start_server_backend
  start_plugins_service
  start_gateway_edge
}

cmd_stop() {
  stop_one "codeg-watchdog" "$WATCHDOG_PID_FILE" "codeg-watchdog"
  stop_one "codeg-gateway" "$GATEWAY_PID_FILE" "codeg-gateway"
  stop_one "codeg-plugins" "$PLUGINS_PID_FILE" "codeg-plugins"
  cleanup_legacy
  stop_one "codeg-server" "$SERVER_PID_FILE" "codeg-server"
}

cmd_watchdog_start() {
  mkdir -p "$DATA_DIR"
  local wpid
  wpid="$(read_pid_file "$WATCHDOG_PID_FILE")"
  if is_pid_comm "$wpid" "codeg-watchdog"; then
    echo "codeg-watchdog already running (PID=${wpid})"
    return 0
  fi
  rm -f "$WATCHDOG_PID_FILE"
  cmd_start
  setsid "$0" watchdog-loop >> "$WATCHDOG_LOG_FILE" 2>&1 < /dev/null &
  local new_wpid=$!
  echo "$new_wpid" > "$WATCHDOG_PID_FILE"
  echo "Started codeg-watchdog (PID=${new_wpid}, interval=15s)"
}

cmd_watchdog_stop() {
  stop_one "codeg-watchdog" "$WATCHDOG_PID_FILE" "codeg-watchdog"
}

cmd_watchdog_loop() {
  local tick=0
  trap 'kill $(jobs -p) 2>/dev/null || true; exit 0' TERM INT
  while true; do
    sleep 15 &
    wait $! || true
    tick=$((tick + 1))
    # Rotate/prune logs hourly (240 * 15s = 3600s)
    if [ $((tick % 240)) -eq 0 ]; then
      rotate_and_prune_logs
    fi
    if ! is_pid_comm "$(read_pid_file "$SERVER_PID_FILE")" "codeg-server"; then
      echo "[$(date -Iseconds)] [watchdog] codeg-server down; restarting..."
      start_server_backend || true
    fi
    if ! is_pid_comm "$(read_pid_file "$PLUGINS_PID_FILE")" "codeg-plugins"; then
      echo "[$(date -Iseconds)] [watchdog] codeg-plugins down; restarting..."
      start_plugins_service || true
    fi
    if ! is_pid_comm "$(read_pid_file "$GATEWAY_PID_FILE")" "codeg-gateway"; then
      echo "[$(date -Iseconds)] [watchdog] codeg-gateway down; restarting..."
      start_gateway_edge || true
    fi
  done
}

cmd_reload_plugins() {
  # Zero-drop hot reload: codeg-gateway (:3088) & codeg-server (:13088) stay untouched!
  stop_one "codeg-plugins" "$PLUGINS_PID_FILE" "codeg-plugins"
  start_plugins_service
}

cmd_reload_gateway() {
  stop_one "codeg-gateway" "$GATEWAY_PID_FILE" "codeg-gateway"
  start_gateway_edge
}

cmd_status() {
  local spid ppid gpid srss prss grss ok=0
  spid="$(read_pid_file "$SERVER_PID_FILE")"
  ppid="$(read_pid_file "$PLUGINS_PID_FILE")"
  gpid="$(read_pid_file "$GATEWAY_PID_FILE")"

  if is_pid_comm "$spid" "codeg-server"; then
    srss="$(ps -o rss= -p "$spid" 2>/dev/null | tr -d ' ' || echo '?')"
    echo "CORE     RUNNING | PID=${spid} | RSS=${srss} KB | http://127.0.0.1:${INTERNAL_PORT}"
  else
    echo "CORE     STOPPED | http://127.0.0.1:${INTERNAL_PORT}"
    ok=1
  fi

  if is_pid_comm "$ppid" "codeg-plugins"; then
    prss="$(ps -o rss= -p "$ppid" 2>/dev/null | tr -d ' ' || echo '?')"
    echo "PLUGINS  RUNNING | PID=${ppid} | RSS=${prss} KB | http://127.0.0.1:${PLUGINS_PORT}"
  else
    echo "PLUGINS  STOPPED | http://127.0.0.1:${PLUGINS_PORT}"
    ok=1
  fi

  if is_pid_comm "$gpid" "codeg-gateway"; then
    grss="$(ps -o rss= -p "$gpid" 2>/dev/null | tr -d ' ' || echo '?')"
    echo "GATEWAY  RUNNING | PID=${gpid} | RSS=${grss} KB | :${PORT} (config=${DATA_DIR}/gateway-config.json)"
  else
    echo "GATEWAY  STOPPED | :${PORT}"
    ok=1
  fi
  local wpid
  wpid="$(read_pid_file "$WATCHDOG_PID_FILE")"
  if is_pid_comm "$wpid" "codeg-watchdog"; then
    echo "WATCHDOG RUNNING | PID=${wpid} | interval=15s"
  else
    echo "WATCHDOG STOPPED | optional (run 'codeg-web watchdog' to auto-heal crashes)"
  fi
  return "$ok"
}

cmd_token() {
  if [ -n "${CODEG_TOKEN:-}" ]; then
    echo "$CODEG_TOKEN"
    return 0
  fi
  local db="${DATA_DIR}/codeg.db"
  if [ ! -f "$db" ]; then
    echo "ERROR: DB not found at $db (start server once first)." >&2
    return 1
  fi
  sqlite3 "$db" "SELECT value FROM app_metadata WHERE key='web_service_token';"
}

cmd_logs() {
  local lines="${1:-40}"
  for entry in "codeg-gateway.log:$GATEWAY_LOG_FILE" "codeg-plugins.log:$PLUGINS_LOG_FILE" "codeg-web.log:$LOG_FILE"; do
    local name="${entry%%:*}"
    local path="${entry#*:}"
    echo "=== ${name} (tail ${lines}) ==="
    if [ -f "$path" ]; then
      tail -n "$lines" "$path" | sed -E 's/(Token: |token[=: ]+|cgw_)[A-Za-z0-9_-]{8,}/\1[REDACTED]/g'
    fi
  done
}

case "${1:-status}" in
  start)          cmd_start ;;
  stop)           cmd_stop ;;
  restart)        cmd_stop && cmd_start ;;
  watchdog)       cmd_watchdog_start ;;
  watchdog-stop)  cmd_watchdog_stop ;;
  watchdog-loop)  cmd_watchdog_loop ;;
  rotate-logs)    rotate_and_prune_logs && echo "Logs rotated/pruned." ;;
  reload-plugins|reload-sidecar) cmd_reload_plugins ;;
  reload-gateway) cmd_reload_gateway ;;
  status)         cmd_status ;;
  token)          cmd_token ;;
  logs)           cmd_logs "${2:-40}" ;;
  url)            echo "http://${HOST}:${PORT}" ;;
  *)
    echo "Usage: codeg-web {start|stop|restart|watchdog|watchdog-stop|rotate-logs|reload-plugins|reload-gateway|status|token|logs [N]|url}"
    exit 2
    ;;
esac
