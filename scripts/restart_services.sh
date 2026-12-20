#!/usr/bin/env bash
# Fire-and-forget restart of the Workshop Web OS services.
#
# Interactive `systemctl --user restart` blocks: stopping workshop-agents
# waits for the agy-hub / opencode subprocess trees (120+ tasks) and can sit
# there for a long time, which hangs AI agent tool calls. This script detaches
# the restarts entirely, logs to /tmp/workshop-restart.log, and exits at once.
#
# Usage: scripts/restart_services.sh [web|agents|all]   (default: all)

set -u
TARGET="${1:-all}"
LOG=/tmp/workshop-restart.log
STAMP=$(date '+%F %T')

restart_unit() {
  echo "[$STAMP] restarting $1" >> "$LOG"
  setsid nohup systemctl --user restart "$1" </dev/null >> "$LOG" 2>&1 &
}

case "$TARGET" in
  web)    restart_unit workshop-web.service ;;
  agents) restart_unit workshop-agents.service ;;
  all)    restart_unit workshop-web.service; restart_unit workshop-agents.service ;;
  *)      echo "usage: $0 [web|agents|all]" >&2; exit 2 ;;
esac

disown -a 2>/dev/null || true
echo "[$STAMP] restart queued ($TARGET); poll with: ps -eo etime,cmd | rg web_ui"
