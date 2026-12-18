"""Workshop inventory, project metadata, and live Moonraker telemetry loaders."""

from __future__ import annotations

import glob
import os
import sys
from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = REPO_ROOT / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

try:
    from snapmaker_live import query_live as query_snapmaker_live
except Exception:
    query_snapmaker_live = None


def resolve_data_dir(explicit: str | None = None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    env_dir = os.environ.get("WORKSHOP_DATA_DIR")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    nested = REPO_ROOT / "data"
    if (nested / "index.yaml").exists():
        return nested
    if (REPO_ROOT / "index.yaml").exists():
        return REPO_ROOT
    return nested


def load_yaml_file(path: Path) -> dict:
    with path.open("r", encoding="utf-8") as fh:
        return yaml.safe_load(fh) or {}


def extract_yaml_item_line_ranges(path: Path) -> dict[str, tuple[int, int]]:
    """Return 1-indexed inclusive (line_start, line_end) ranges for entries in a top-level `items:` list."""
    try:
        text = path.read_text(encoding="utf-8")
        root = yaml.compose(text)
    except Exception:
        return {}
    if not isinstance(root, yaml.MappingNode):
        return {}

    lines = text.splitlines()
    ranges: dict[str, tuple[int, int]] = {}
    top_items = root.value
    for idx, (k_node, v_node) in enumerate(top_items):
        if k_node.value != "items" or not isinstance(v_node, yaml.SequenceNode):
            continue
        section_end = top_items[idx + 1][0].start_mark.line if idx + 1 < len(top_items) else len(lines)
        starts: list[tuple[yaml.Node, int]] = []
        for elem in v_node.value:
            start = elem.start_mark.line + 1
            if start > 1 and not lines[start - 1].lstrip().startswith("-"):
                prev = start - 1
                while prev >= 1 and lines[prev - 1].strip() == "":
                    prev -= 1
                if prev >= 1 and lines[prev - 1].lstrip().startswith("-"):
                    start = prev
            starts.append((elem, start))

        for i, (elem, start) in enumerate(starts):
            if not isinstance(elem, yaml.MappingNode):
                continue
            item_id: str | None = None
            for ek, ev in elem.value:
                if ek.value == "id" and isinstance(ev, yaml.ScalarNode):
                    item_id = str(ev.value)
                    break
            if not item_id:
                continue
            raw_end = starts[i + 1][1] - 1 if i + 1 < len(starts) else section_end
            bullet_indent = len(lines[start - 1]) - len(lines[start - 1].lstrip(" "))
            end = min(max(start, raw_end), len(lines))
            while end > start:
                ln = lines[end - 1]
                stripped = ln.strip()
                if stripped == "":
                    end -= 1
                elif stripped.startswith("#") and (len(ln) - len(ln.lstrip(" "))) <= bullet_indent:
                    end -= 1
                else:
                    break
            ranges[item_id] = (start, end)
    return ranges


def _list_project_files(data_dir: Path, project_dir: Path, max_files: int = 200) -> list[dict]:
    if not project_dir.exists() or not project_dir.is_dir():
        return []
    files: list[dict] = []
    for p in sorted(project_dir.rglob("*")):
        if len(files) >= max_files:
            break
        rel_parts = p.relative_to(project_dir).parts
        if any(part.startswith(".") or part in ("node_modules", "__pycache__") for part in rel_parts):
            continue
        if p.is_file():
            try:
                st = p.stat()
            except OSError:
                continue
            files.append(
                {
                    "name": p.name,
                    "path": p.relative_to(data_dir).as_posix(),
                    "rel_path": p.relative_to(project_dir).as_posix(),
                    "ext": p.suffix.lower(),
                    "size": st.st_size,
                    "mtime": int(st.st_mtime),
                }
            )
    return files


def build_inventory_payload(data_dir: Path) -> dict:
    """Aggregate index.yaml, machine specs, accessory specs, furniture, rooms, and projects."""
    index_path = data_dir / "index.yaml"
    if not index_path.exists():
        raise FileNotFoundError(
            f"index.yaml not found in {data_dir}. Clone your private data repository into {data_dir} "
            "or pass --data-dir / set WORKSHOP_DATA_DIR."
        )
    index_data = load_yaml_file(index_path)

    machines_by_id: dict[str, dict] = {}
    for entry in index_data.get("machines", []):
        spec_rel = entry.get("spec_file")
        spec_data = {}
        if spec_rel:
            spec_path = data_dir / spec_rel
            if spec_path.exists():
                spec_data = load_yaml_file(spec_path)
        merged = {
            "id": entry.get("id"),
            "name": entry.get("name"),
            "category": entry.get("category"),
            "status": entry.get("status"),
            "spec_file": spec_rel,
            "details": spec_data,
        }
        machines_by_id[merged["id"]] = merged

    accessory_details_by_id: dict[str, dict] = {}
    accessory_domains: dict[str, str] = {}
    for acc_file in sorted(glob.glob(str(data_dir / "specs" / "accessories" / "*.yaml"))):
        acc_path = Path(acc_file)
        rel_path = acc_path.relative_to(data_dir).as_posix()
        acc_data = load_yaml_file(acc_path)
        line_ranges = extract_yaml_item_line_ranges(acc_path)
        domain = acc_data.get("domain") or acc_path.stem.replace("-", " ").title()
        accessory_domains[rel_path] = domain
        for item in acc_data.get("items", []):
            if "id" in item:
                rng = line_ranges.get(str(item["id"]))
                accessory_details_by_id[item["id"]] = {
                    "domain": domain,
                    "spec_file": rel_path,
                    "item": item,
                    "line_start": rng[0] if rng else None,
                    "line_end": rng[1] if rng else None,
                }

    accessories: list[dict] = []
    for entry in index_data.get("accessories", []):
        aid = entry.get("id")
        detail_wrap = accessory_details_by_id.get(aid, {})
        item = detail_wrap.get("item", {})
        spec_rel = entry.get("spec_file") or detail_wrap.get("spec_file")
        domain = detail_wrap.get("domain") or accessory_domains.get(spec_rel or "", "General")
        accessories.append(
            {
                "id": aid,
                "name": entry.get("name"),
                "machine_ref": entry.get("machine_ref"),
                "compatible_machine_refs": item.get("compatible_machine_refs", []),
                "status": entry.get("status"),
                "category": item.get("category", "Uncategorized"),
                "domain": domain,
                "spec_file": spec_rel,
                "line_start": detail_wrap.get("line_start"),
                "line_end": detail_wrap.get("line_end"),
                "stock": item.get("stock", {}),
                "source": item.get("source", {}),
                "specs": item.get("specs", {}),
                "notes": item.get("notes", ""),
                "raw": item,
            }
        )

    furniture_details_by_id: dict[str, dict] = {}
    for furn_file in sorted(glob.glob(str(data_dir / "specs" / "furniture" / "*.yaml"))):
        furn_path = Path(furn_file)
        rel_path = furn_path.relative_to(data_dir).as_posix()
        furn_data = load_yaml_file(furn_path)
        line_ranges = extract_yaml_item_line_ranges(furn_path)
        domain = furn_data.get("domain") or furn_path.stem.replace("-", " ").title()
        for item in furn_data.get("items", []):
            if "id" in item:
                rng = line_ranges.get(str(item["id"]))
                furniture_details_by_id[item["id"]] = {
                    "domain": domain,
                    "spec_file": rel_path,
                    "item": item,
                    "line_start": rng[0] if rng else None,
                    "line_end": rng[1] if rng else None,
                }

    furniture: list[dict] = []
    for entry in index_data.get("furniture", []):
        fid = entry.get("id")
        detail_wrap = furniture_details_by_id.get(fid, {})
        item = detail_wrap.get("item", {})
        spec_rel = entry.get("spec_file") or detail_wrap.get("spec_file")
        furniture.append(
            {
                "id": fid,
                "name": entry.get("name") or item.get("name"),
                "category": entry.get("category") or item.get("category", "Furniture"),
                "status": entry.get("status") or item.get("status", "in_place"),
                "state": entry.get("state") or item.get("state", "as_is"),
                "room_ref": entry.get("room_ref") or item.get("room_ref"),
                "spec_file": spec_rel,
                "line_start": detail_wrap.get("line_start"),
                "line_end": detail_wrap.get("line_end"),
                "details": item,
            }
        )

    rooms: list[dict] = []
    for entry in index_data.get("rooms", []):
        spec_rel = entry.get("spec_file")
        spec_data = {}
        if spec_rel:
            spec_path = data_dir / spec_rel
            if spec_path.exists():
                spec_data = load_yaml_file(spec_path)
        rooms.append(
            {
                "id": entry.get("id"),
                "name": entry.get("name"),
                "category": entry.get("category", "Room"),
                "status": entry.get("status", "active"),
                "state": entry.get("state", "as_is"),
                "spec_file": spec_rel,
                "details": spec_data,
            }
        )

    projects: list[dict] = []
    for entry in index_data.get("projects", []):
        proj_rel = entry.get("spec_file") or entry.get("path")
        proj_data = {}
        proj_dir: Path | None = None
        proj_dir_rel: str | None = None
        tasks_path_rel: str | None = None
        tasks_md: str = ""

        if proj_rel:
            p_path = data_dir / proj_rel
            if p_path.is_dir():
                proj_dir = p_path
                p_path = p_path / "project.yaml"
            else:
                proj_dir = p_path.parent
            if p_path.exists():
                proj_data = load_yaml_file(p_path)
            if proj_dir and proj_dir.exists() and proj_dir.is_dir():
                proj_dir_rel = proj_dir.relative_to(data_dir).as_posix()
                t_path = proj_dir / "tasks.md"
                if t_path.exists() and t_path.is_file():
                    tasks_path_rel = t_path.relative_to(data_dir).as_posix()
                    try:
                        tasks_md = t_path.read_text(encoding="utf-8")
                    except Exception:
                        tasks_md = ""

        projects.append(
            {
                **entry,
                "dir_path": proj_dir_rel,
                "tasks_path": tasks_path_rel,
                "tasks_md": tasks_md,
                "files": _list_project_files(data_dir, proj_dir) if proj_dir else [],
                "details": proj_data,
            }
        )

    return {
        "schema_version": index_data.get("schema_version", "1.0"),
        "updated_at": index_data.get("updated_at"),
        "counts": {
            "machines": len(machines_by_id),
            "accessories": len(accessories),
            "furniture": len(furniture),
            "rooms": len(rooms),
            "projects": len(projects),
        },
        "machines": list(machines_by_id.values()),
        "accessories": accessories,
        "furniture": furniture,
        "rooms": rooms,
        "projects": projects,
    }


def list_cad_files(data_dir: Path) -> list[dict]:
    """Discover SolidCraft-compatible CAD and mesh files under data/projects/."""
    exts = {".sc", ".step", ".stp", ".igs", ".iges", ".stl", ".glb", ".gltf", ".3mf", ".obj"}
    projects_dir = data_dir / "projects"
    if not projects_dir.exists():
        return []
    found: list[dict] = []
    for p in sorted(projects_dir.rglob("*")):
        if not p.is_file():
            continue
        lower_name = p.name.lower()
        is_sc_json = lower_name.endswith(".sc.json")
        if p.suffix.lower() in exts or is_sc_json:
            rel = p.relative_to(data_dir).as_posix()
            found.append(
                {
                    "name": p.name,
                    "ext": ".sc.json" if is_sc_json else p.suffix.lower(),
                    "path": rel,
                    "size_kb": round(p.stat().st_size / 1024, 1),
                }
            )
    return found
