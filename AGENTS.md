# Workshop Spec System (OpenSpec Style)

This workspace manages workshop machines, accessories, tooling, and projects in a text-based, zero-database YAML layout split across two Git repositories:

- **Workspace root (`.`, public repo):** Tooling, Web UI (`scripts/`), examples (`examples/data/`), and documentation.
- **`data/` (private repo, gitignored in root):** Personal **Source of Truth** containing `index.yaml`, `specs/`, and `projects/`.

## Language Rule

- **All repository files** (YAML specs, Markdown docs, project notes, comments, keys/values, and scripts) in both repositories **MUST be written in English**, regardless of the language used in chat or voice conversations with the user.

## Directory Layout & Reference IDs (under `data/`)

- `data/index.yaml` — Central registry of all assigned reference IDs:
  - **`M-xxx`** — Machines (`data/specs/machines/M-xxx-<slug>.yaml`)
  - **`A-xxx`** — Accessories, build plates, spare hotends, tooling (`data/specs/accessories/<domain>.yaml`)
  - **`F-xxx`** — Furniture, workbenches, cabinets & fixtures (`data/specs/furniture/<domain>.yaml`)
  - **`R-xxx`** — Rooms, floorplans, utilities & zones (`data/specs/rooms/R-xxx-<slug>.yaml`)
  - **`P-xxx`** — Projects (`data/projects/P-xxx-<slug>/project.yaml` & `tasks.md`)
  - **`W-xxx`** — Maintenance logs (`data/maintenance/W-xxx-<slug>.md` or inline in machine specs)

## Directives for AI Assistants

1. **Direct File Access:** Read and update `data/index.yaml`, `data/specs/`, and `data/projects/` directly via file tools (`read_file`, `edit_file`, `write_file`). Always keep `data/index.yaml` synchronized when adding or renaming IDs.
2. **Preserve Repository Separation:** Keep personal inventory data, LAN IPs, order details, and projects strictly inside `data/` (the private repo). Never commit personal data or private IPs to the public root repository.
3. **Preserve Reference Integrity:** Assign sequential unique IDs (`M-002`, `A-006`, `P-001`, ...) and link projects via `machine_refs` and `accessory_refs`.
4. **On-Demand Live Telemetry:** For Moonraker-enabled machines (configured with `network.ip` and `network.moonraker_api` in `data/specs/machines/*.yaml`), run `python3 scripts/snapmaker_live.py` whenever live filament, nozzle, or print status is needed. If the machine is powered off, fall back to `last_live_snapshot` in its machine YAML spec.
