#!/usr/bin/env python3
"""
Direct live query helper for a Moonraker-enabled Snapmaker U1 (or compatible Klipper printer).
Database-free; uses Python standard library (with optional PyYAML to auto-read IP from data/).

Usage:
  python3 scripts/snapmaker_live.py                      # Auto-detect IP from data/ or SNAPMAKER_IP
  python3 scripts/snapmaker_live.py 192.0.2.100          # Explicit printer IP
  python3 scripts/snapmaker_live.py --files              # Stored G-code files & recent print history
  python3 scripts/snapmaker_live.py --data-dir ./data    # Custom data directory
"""

from __future__ import annotations

import argparse
import colorsys
import json
import os
import re
import urllib.parse
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def default_data_dir() -> Path:
    env_dir = os.environ.get("WORKSHOP_DATA_DIR")
    if env_dir:
        return Path(env_dir).expanduser().resolve()
    candidate = REPO_ROOT / "data"
    if (candidate / "index.yaml").exists() or candidate.is_dir():
        return candidate
    return REPO_ROOT


def _extract_ip_from_yaml(path: Path) -> tuple[str | None, str | None]:
    """Return (machine_id, ip) if the machine spec defines a Moonraker endpoint."""
    text = path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore

        doc = yaml.safe_load(text) or {}
        net = doc.get("network") or {}
        if isinstance(net, dict) and (net.get("moonraker_api") or net.get("live_query_script")):
            ip = net.get("ip")
            if ip:
                return str(doc.get("id") or path.stem), str(ip)
        return None, None
    except Exception:
        if "moonraker_api" not in text and "live_query_script" not in text:
            return None, None
        id_match = re.search(r"^id:\s*([^\s#]+)", text, re.MULTILINE)
        ip_match = re.search(r"^\s+ip:\s*([^\s#]+)", text, re.MULTILINE)
        if ip_match:
            return (id_match.group(1) if id_match else path.stem), ip_match.group(1)
        return None, None


def resolve_printer_target(
    ip: str | None = None,
    data_dir: Path | None = None,
    machine_id: str | None = None,
) -> tuple[str, str]:
    """Resolve (machine_id, ip) from CLI arg, SNAPMAKER_IP env var, or data/specs/machines/*.yaml."""
    if ip:
        return machine_id or "printer", ip

    env_ip = os.environ.get("SNAPMAKER_IP")
    if env_ip:
        return machine_id or "printer", env_ip.strip()

    base = data_dir or default_data_dir()
    machines_dir = base / "specs" / "machines"
    if machines_dir.is_dir():
        for spec_path in sorted(machines_dir.glob("*.yaml")):
            found_id, found_ip = _extract_ip_from_yaml(spec_path)
            if not found_ip:
                continue
            if machine_id is None or found_id == machine_id:
                return found_id or (machine_id or "printer"), found_ip

    raise ValueError(
        "No Moonraker printer IP found. Pass an IP argument, set SNAPMAKER_IP, "
        f"or configure network.ip + network.moonraker_api in {machines_dir}/*.yaml."
    )


def hex_to_color_name(hex_str: str) -> str:
    clean = hex_str.strip().lstrip("#")[:6].upper()
    if len(clean) < 6:
        return hex_str
    r, g, b = (int(clean[i : i + 2], 16) / 255.0 for i in (0, 2, 4))
    h, s, v = colorsys.rgb_to_hsv(r, g, b)
    deg = h * 360.0
    if v < 0.12:
        name = "Black"
    elif s < 0.12:
        name = "White" if v > 0.92 else ("Light Gray / Silver" if v > 0.72 else ("Gray" if v > 0.38 else "Dark Gray"))
    elif deg < 15 or deg >= 345:
        name = "Pink" if (s < 0.45 and v > 0.8) else "Red"
    elif deg < 40:
        name = "Brown" if v < 0.55 else "Orange"
    elif deg < 68:
        name = "Yellow"
    elif deg < 165:
        name = "Green"
    elif deg < 200:
        name = "Cyan / Teal"
    elif deg < 255:
        name = "Blue"
    elif deg < 295:
        name = "Purple"
    else:
        name = "Magenta"
    return f"{name} (#{clean})"


def query_live(
    ip: str | None = None,
    *,
    data_dir: Path | None = None,
    machine_id: str | None = None,
) -> dict:
    resolved_id, resolved_ip = resolve_printer_target(ip=ip, data_dir=data_dir, machine_id=machine_id)
    objs = ["extruder", "extruder1", "extruder2", "extruder3", "print_task_config", "print_stats"]
    q = "&".join(urllib.parse.quote(o) for o in objs)
    url = f"http://{resolved_ip}:7125/printer/objects/query?{q}"
    with urllib.request.urlopen(url, timeout=3) as resp:
        st = json.loads(resp.read().decode("utf-8"))["result"]["status"]

    ptc = st.get("print_task_config", {})
    vendors = ptc.get("filament_vendor", [])
    types = ptc.get("filament_type", [])
    subtypes = ptc.get("filament_sub_type", [])
    exists = ptc.get("filament_exist", [])
    rgba = ptc.get("filament_color_rgba", [])

    heads = {}
    for idx, key in enumerate(["extruder", "extruder1", "extruder2", "extruder3"]):
        ext = st.get(key, {})
        has_fil = exists[idx] if idx < len(exists) else False
        fil_str = "Empty"
        if has_fil:
            v = vendors[idx] if idx < len(vendors) else ""
            t = types[idx] if idx < len(types) else ""
            sub = subtypes[idx] if idx < len(subtypes) else ""
            col = hex_to_color_name(rgba[idx]) if idx < len(rgba) and rgba[idx] else ""
            fil_str = " ".join(x for x in [v, t, sub] if x) + (f" - {col}" if col else "")
        heads[f"T{idx}"] = {
            "nozzle_mm": ext.get("nozzle_diameter"),
            "volume_type": ext.get("nozzle_volume_type"),
            "state": ext.get("state"),
            "switch_count": ext.get("switch_count"),
            "temperature_c": ext.get("temperature"),
            "filament": fil_str,
        }

    return {
        "machine_id": resolved_id,
        "ip": resolved_ip,
        "printer_state": st.get("print_stats", {}).get("state"),
        "filename": st.get("print_stats", {}).get("filename"),
        "toolheads": heads,
    }


def query_files(
    ip: str | None = None,
    *,
    data_dir: Path | None = None,
    machine_id: str | None = None,
) -> dict:
    _, resolved_ip = resolve_printer_target(ip=ip, data_dir=data_dir, machine_id=machine_id)
    out = {}
    with urllib.request.urlopen(f"http://{resolved_ip}:7125/server/files/list?root=gcodes", timeout=5) as r:
        data = json.loads(r.read().decode("utf-8")).get("result", [])
        out["files"] = [item.get("path") for item in data]
    with urllib.request.urlopen(f"http://{resolved_ip}:7125/server/history/list?limit=50", timeout=5) as r2:
        jobs = json.loads(r2.read().decode("utf-8")).get("result", {}).get("jobs", [])
        out["recent_history"] = list(dict.fromkeys(j.get("filename") for j in jobs))
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="Query Moonraker live telemetry for a printer.")
    parser.add_argument("ip", nargs="?", default=None, help="Printer IP (optional; defaults to data/ machine spec or SNAPMAKER_IP)")
    parser.add_argument("--data-dir", default=None, help="Workshop data directory containing specs/machines/")
    parser.add_argument("--machine-id", default=None, help="Machine ID to look up in specs/machines/ (e.g. M-001)")
    parser.add_argument("--files", action="store_true", help="List stored G-code files and recent print history")
    args = parser.parse_args()

    data_dir = Path(args.data_dir).expanduser().resolve() if args.data_dir else None
    if args.files:
        print(json.dumps(query_files(args.ip, data_dir=data_dir, machine_id=args.machine_id), indent=2, ensure_ascii=False))
    else:
        print(json.dumps(query_live(args.ip, data_dir=data_dir, machine_id=args.machine_id), indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
