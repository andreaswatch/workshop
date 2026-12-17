# Workshop Spec System & Web OS

Text-based, version-controllable management for **machines**, **accessories / tooling**, **rooms / furniture**, and **projects** in an OpenSpec-inspired YAML layout — paired with a modular **Workshop Web OS** (Desktop Dockview splits + Mobile layout, persistent Antigravity `agy --hub` and OpenCode AI sidebars, plugin architecture, sandboxed Read/Write VFS, SolidCraft 3D CAD embed, and live MCP-to-Browser control).

## Two-Repository Architecture

Tooling and personal workshop data are cleanly separated into two Git repositories:

- **Public repository (this repo):** FastAPI backend (`backend/`), prebuilt React/Dockview frontend (`web/dist/`), MCP UI bridge (`scripts/workshop_mcp.py`), agent gateway for Antigravity and OpenCode (`scripts/agent_gateway.py`), systemd installer, AI instructions (`AGENTS.md`, `GEMINI.md`), plugin docs (`docs/plugins.md`), and schema examples (`examples/data/`).
- **Private data repository (`data/`, gitignored here):** Your personal `index.yaml`, `specs/`, `projects/`, and private `plugins/`.

```text
workshop/                 # Public repo (tooling & Workshop Web OS)
├── backend/              # FastAPI server: Inventory, RW VFS, Git, Plugins, WS Bridge
├── web/                  # React + TypeScript + Dockview + CodeMirror (prebuilt web/dist/)
├── scripts/              # web_ui.py, agent_gateway.py, workshop_mcp.py, install_service.sh
├── docs/                 # remote-access.md, plugins.md
├── examples/data/        # Minimal example dataset to test the Web UI
├── AGENTS.md             # AI assistant conventions
└── data/                 # Private repo (gitignored; cloned separately)
    ├── index.yaml        # Central ID registry (M-xxx, A-xxx, F-xxx, R-xxx, P-xxx, W-xxx)
    ├── specs/
    └── projects/         # P-xxx-<slug>/project.yaml + tasks.md + CAD/code files
```

## Quick Start

1. Clone this repository and either clone your private data repository into `data/` or try the bundled example dataset. The frontend production bundle (`web/dist/`) is committed in this repository, so **Node.js is not required on the server**.

```bash
# Option A: Install as a systemd user service (auto-creates .venv & installs Python deps):
./scripts/install_service.sh --port 8090 --host 0.0.0.0 --data-dir ./data

# Option B: Run directly for development or with the example dataset:
python3 -m venv .venv && .venv/bin/pip install -e .
.venv/bin/python scripts/web_ui.py --data-dir examples/data --port 8090
```

2. Service management:

```bash
systemctl --user status workshop-web.service
journalctl --user -u workshop-web.service -f
```

3. **Plugins, File System Access & Agent Sidebar Control:** See [docs/plugins.md](./docs/plugins.md) for drop-in plugin manifests (`plugins/` or `data/plugins/`) and registering `scripts/workshop_mcp.py` so both `agy --hub` and OpenCode can drive the live Web UI and SolidCraft 3D viewport. See [docs/remote-access.md](./docs/remote-access.md) for HTTPS behind Nginx Proxy Manager.
4. **Workshop OS files in the explorer:** The Workshop sidebar has a third tree mode, **OS**, next to *Workshop* and *Files*. It browses the Workshop Web OS repository itself (`backend/`, `web/`, `scripts/`, `docs/`, ...) with full read/write access (create, upload, move, delete) in the same editor. OS paths use the `@os/` wire prefix (e.g. `@os/backend/fs_api.py`) on the `/api/fs/*` endpoints; unprefixed paths still mean workshop-data. `.git`, `.venv`, `node_modules`, `__pycache__`, and `.pytest_cache` are blocked, and when `data/` lives inside the repo it is excluded from the OS tree (use the *Files* mode for it).

## Agent Sidebars

The agent gateway starts both agents on loopback and serves them through the same public
listener (and therefore the same HTTPS origin behind a reverse proxy):

| Sidebar | Gateway path | Upstream |
| :--- | :--- | :--- |
| Antigravity (`agy --hub`) | `/__open` → `/?hostTheme=dark` | `127.0.0.1:4400` |
| OpenCode (`opencode serve`) | `/__opencode/` | `127.0.0.1:4499` |

Both sidebars dock independently on the left or right, or open as mobile drawers. An optional
dedicated OpenCode listener on port `4402` remains available via `--opencode-port`; point the
Web UI at it with `--opencode-url` if you prefer a separate host. Use `--no-opencode` on the
gateway to disable OpenCode entirely. Terminal clients on other devices can join the same
shared sessions with `opencode attach http://<host>:4402 --dir <project>`; see
[docs/plugins.md](./docs/plugins.md#5-shared-sessions-across-devices).

## Layout & Reference IDs (inside `data/`)

| Prefix | Domain | Path (relative to `data/`) |
| :--- | :--- | :--- |
| **`M-xxx`** | Machines & technical specifications | `specs/machines/` |
| **`A-xxx`** | Accessories, build plates, spare hotends, tooling | `specs/accessories/` |
| **`F-xxx`** | Furniture, workbenches, cabinets & fixtures | `specs/furniture/` |
| **`R-xxx`** | Rooms, floorplans, utilities & zones | `specs/rooms/` |
| **`P-xxx`** | Projects (`project.yaml` + `tasks.md`) | `projects/` |
| **`W-xxx`** | Maintenance logs | `maintenance/` |

## On-Demand Live Telemetry (Moonraker)

For Moonraker-enabled printers (configured with `network.ip` and `network.moonraker_api` in `data/specs/machines/*.yaml`, or via `SNAPMAKER_IP`):

```bash
# Query live print state, nozzles, temperatures, loaded filaments & colors:
python3 scripts/snapmaker_live.py

# Explicit IP or custom data directory:
python3 scripts/snapmaker_live.py 192.0.2.100
python3 scripts/snapmaker_live.py --data-dir ./data --files
```
