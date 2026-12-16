# Workshop Spec System

Text-based, version-controllable management for **machines**, **accessories / tooling**, and **projects** in an OpenSpec-inspired YAML layout — with zero database overhead and a lightweight mobile-friendly Web UI.

## Two-Repository Architecture

Tooling and personal workshop data are cleanly separated into two Git repositories:

- **Public repository (this repo):** Scripts (`scripts/`), Web UI, systemd user service installer, AI assistant instructions (`AGENTS.md`, `GEMINI.md`), and schema examples (`examples/data/`).
- **Private data repository (`data/`, gitignored here):** Your personal `index.yaml`, `specs/`, and `projects/`.

```text
workshop/                 # Public repo (tooling & Web UI)
├── scripts/              # Web UI, live Moonraker telemetry helper, systemd installer
├── examples/data/        # Minimal example dataset to test the Web UI
├── AGENTS.md             # AI assistant conventions
└── data/                 # Private repo (gitignored; cloned separately)
    ├── index.yaml        # Central ID registry (M-xxx, A-xxx, P-xxx, W-xxx)
    ├── specs/
    │   ├── machines/     # M-xxx-<slug>.yaml
    │   └── accessories/  # <domain>.yaml
    └── projects/         # P-xxx-<slug>/project.yaml + tasks.md
```

## Quick Start

1. Clone this repository and either clone your private data repository into `data/` or try the bundled example dataset:

```bash
# Option A: Clone your private data repo into data/
git clone <your-private-workshop-data-repo> data

# Option B: Try the Web UI with the example dataset
python3 scripts/web_ui.py --data-dir examples/data
```

2. Run the Web UI (reads YAML directly from disk on every request; requires `PyYAML`):

```bash
# Listen on 0.0.0.0:8080 using ./data (or $WORKSHOP_DATA_DIR):
python3 scripts/web_ui.py

# Custom port or data directory:
python3 scripts/web_ui.py --port 8090 --data-dir ./data
```

3. Install as a `systemd` user service (default `0.0.0.0:8090`, pointing to `./data`):

```bash
./scripts/install_service.sh
# Custom options or uninstall:
./scripts/install_service.sh --port 8090 --host 0.0.0.0 --data-dir ./data
./scripts/install_service.sh --uninstall
```

Service management:

```bash
systemctl --user status workshop-web.service
journalctl --user -u workshop-web.service -f
```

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
