#!/usr/bin/env bash
set -euo pipefail

# Install or uninstall the Workshop Web UI as a systemd user service.
# Usage:
#   ./scripts/install_service.sh [--port 8090] [--host 0.0.0.0] [--data-dir ./data]
#   ./scripts/install_service.sh --uninstall

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATE_FILE="${SCRIPT_DIR}/workshop-web.service.in"
SERVICE_NAME="workshop-web.service"
USER_SYSTEMD_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
TARGET_FILE="${USER_SYSTEMD_DIR}/${SERVICE_NAME}"

HOST="0.0.0.0"
PORT="8090"
DATA_DIR="${REPO_ROOT}/data"
UNINSTALL=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)
      PORT="${2:-}"
      shift 2
      ;;
    --host)
      HOST="${2:-}"
      shift 2
      ;;
    --data-dir)
      DATA_DIR="${2:-}"
      shift 2
      ;;
    --uninstall)
      UNINSTALL=true
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--port <port>] [--host <host>] [--data-dir <path>] [--uninstall]"
      echo "  --port <port>      Listen port (default: 8090)"
      echo "  --host <host>      Bind address (default: 0.0.0.0)"
      echo "  --data-dir <path>  Workshop data directory (default: ${REPO_ROOT}/data)"
      echo "  --uninstall        Stop, disable, and remove ${SERVICE_NAME}"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "${UNINSTALL}" == "true" ]]; then
  echo "Uninstalling ${SERVICE_NAME}..."
  systemctl --user disable --now "${SERVICE_NAME}" 2>/dev/null || true
  rm -f "${TARGET_FILE}"
  systemctl --user daemon-reload
  echo "Removed ${TARGET_FILE}."
  exit 0
fi

# Resolve DATA_DIR to an absolute path
if [[ "${DATA_DIR}" != /* ]]; then
  DATA_DIR="$(cd "${DATA_DIR}" 2>/dev/null && pwd || echo "${REPO_ROOT}/${DATA_DIR}")"
fi

SYSTEM_PYTHON="$(command -v python3 || true)"
if [[ -z "${SYSTEM_PYTHON}" ]]; then
  echo "Error: python3 not found in PATH." >&2
  exit 1
fi

VENV_DIR="${REPO_ROOT}/.venv"
if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
  echo "Creating Python virtual environment at ${VENV_DIR}..."
  if ! "${SYSTEM_PYTHON}" -m venv "${VENV_DIR}"; then
    echo "Error: Failed to create virtualenv. On Debian/Ubuntu run: sudo apt-get install -y python3-venv" >&2
    exit 1
  fi
fi

PYTHON_BIN="${VENV_DIR}/bin/python"
if ! "${PYTHON_BIN}" -c "import fastapi, uvicorn, yaml, mcp" >/dev/null 2>&1; then
  echo "Installing Workshop Web OS backend dependencies into ${VENV_DIR}..."
  "${VENV_DIR}/bin/pip" install --quiet --upgrade pip
  "${VENV_DIR}/bin/pip" install --quiet -r "${REPO_ROOT}/requirements.txt"
fi

if [[ ! -f "${TEMPLATE_FILE}" ]]; then
  echo "Error: Template not found at ${TEMPLATE_FILE}" >&2
  exit 1
fi

mkdir -p "${USER_SYSTEMD_DIR}"

sed \
  -e "s|{{REPO_ROOT}}|${REPO_ROOT}|g" \
  -e "s|{{PYTHON_BIN}}|${PYTHON_BIN}|g" \
  -e "s|{{HOST}}|${HOST}|g" \
  -e "s|{{PORT}}|${PORT}|g" \
  -e "s|{{DATA_DIR}}|${DATA_DIR}|g" \
  "${TEMPLATE_FILE}" > "${TARGET_FILE}"

systemctl --user daemon-reload
systemctl --user enable "${SERVICE_NAME}"
systemctl --user restart "${SERVICE_NAME}"

# Ensure user services start at boot without an active login session
if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "${USER}" >/dev/null 2>&1 || true
fi

echo "Installed and started ${SERVICE_NAME} (${TARGET_FILE})."
echo "Data directory: ${DATA_DIR}"
echo "Listening on http://${HOST}:${PORT}"
systemctl --user --no-pager --lines=5 status "${SERVICE_NAME}"
