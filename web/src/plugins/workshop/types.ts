import type { FsTreeNode, InventoryPayload } from "../../sdk/types";

export type Section = "projects" | "machines" | "accessories" | "furniture" | "rooms";
export type EntityKind = "machine" | "accessory" | "furniture" | "room";
export type TreeMode = "workshop" | "files" | "os";
export type ViewMode = "view" | "item-yaml" | "source";

/** Wire prefix selecting the Workshop OS repository root instead of workshop-data. */
export const OS_PREFIX = "@os";

export function isOsPath(path: string): boolean {
  const cleaned = (path || "").replace(/^\/+/, "");
  return cleaned === OS_PREFIX || cleaned.startsWith(`${OS_PREFIX}/`);
}

export function stripOsPrefix(path: string): string {
  const cleaned = (path || "").replace(/^\/+/, "");
  return isOsPath(cleaned) ? cleaned.slice(OS_PREFIX.length).replace(/^\/+/, "") : cleaned;
}

/** Short human label for one path segment in breadcrumbs (the @os segment reads "Workshop OS"). */
export function fsSegmentLabel(segment: string): string {
  return segment === OS_PREFIX ? "Workshop OS" : segment;
}

export type ExplorerSelection =
  | { kind: "section"; section: Section }
  | { kind: "project"; projectId: string }
  | { kind: "entity"; entityKind: EntityKind; id: string }
  | { kind: "dir"; path: string }
  | { kind: "file"; path: string };

export const SECTION_LABELS: Record<Section, string> = {
  projects: "Projects",
  machines: "Machines",
  accessories: "Parts & Tooling",
  furniture: "Furniture",
  rooms: "Rooms",
};

export const SECTION_DEFAULT_DIRS: Record<Section, string> = {
  projects: "projects",
  machines: "specs/machines",
  accessories: "specs/accessories",
  furniture: "specs/furniture",
  rooms: "specs/rooms",
};

export function panelIdForSelection(sel: ExplorerSelection): string {
  switch (sel.kind) {
    case "section":
      return `ws:section:${sel.section}`;
    case "project":
      return `ws:project:${sel.projectId}`;
    case "entity":
      return `ws:entity:${sel.entityKind}:${sel.id}`;
    case "dir":
      return `ws:dir:${sel.path || "__root__"}`;
    case "file":
      return `ws:file:${sel.path}`;
  }
}

export function defaultTitleForSelection(
  sel: ExplorerSelection,
  inventory: InventoryPayload | null
): string {
  switch (sel.kind) {
    case "section":
      return SECTION_LABELS[sel.section];
    case "project": {
      const proj = inventory?.projects.find((p) => p.id === sel.projectId);
      const name = proj?.title || proj?.name;
      return name ? `${sel.projectId} · ${name}` : sel.projectId;
    }
    case "entity": {
      let ent: Record<string, any> | undefined;
      if (inventory) {
        if (sel.entityKind === "machine") ent = inventory.machines.find((m) => m.id === sel.id);
        else if (sel.entityKind === "accessory") ent = inventory.accessories.find((a) => a.id === sel.id);
        else if (sel.entityKind === "furniture") ent = (inventory.furniture || []).find((f) => f.id === sel.id);
        else if (sel.entityKind === "room") ent = (inventory.rooms || []).find((r) => r.id === sel.id);
      }
      return ent?.name ? `${sel.id} · ${ent.name}` : sel.id;
    }
    case "dir":
      if (sel.path === OS_PREFIX) return "Workshop OS";
      return sel.path ? sel.path.split("/").pop() || sel.path : "workshop-data";
    case "file":
      return sel.path.split("/").pop() || sel.path;
  }
}


export interface VirtualYamlItem {
  id: string;
  name: string;
  entityKind: "accessory" | "furniture";
  specFile: string;
  domain: string;
  status?: string;
  category?: string;
  lineStart?: number | null;
  lineEnd?: number | null;
  raw: Record<string, any>;
}

export interface ParsedTask {
  lineIndex: number;
  checked: boolean;
  text: string;
}

export function statusClass(status?: string): string {
  const s = (status || "").toLowerCase();
  if (["in_stock", "available", "operational", "active", "completed", "in_place"].includes(s)) return "badge-ok";
  if (["partial_stock", "in_progress", "planned", "draft", "covered"].includes(s)) return "badge-warn";
  if (["mounted", "installed", "fixed_installation"].includes(s)) return "badge-info";
  if (["broken", "error", "out_of_stock"].includes(s)) return "badge-err";
  return "";
}

export function isCadPath(path: string): boolean {
  const lower = path.toLowerCase();
  return [
    ".sc",
    ".sc.json",
    ".step",
    ".stp",
    ".igs",
    ".iges",
    ".stl",
    ".glb",
    ".gltf",
    ".3mf",
    ".obj",
  ].some((ext) => lower.endsWith(ext));
}

export function isImagePath(path: string): boolean {
  const lower = path.toLowerCase();
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].some((e) => lower.endsWith(e));
}

export function isMarkdownPath(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

export function isYamlPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".yaml") || lower.endsWith(".yml");
}

export function parseMarkdownTasks(md: string): ParsedTask[] {
  const tasks: ParsedTask[] = [];
  const lines = md.split("\n");
  lines.forEach((line, idx) => {
    const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
    if (m) {
      tasks.push({ lineIndex: idx, checked: m[1].toLowerCase() === "x", text: m[2] });
    }
  });
  return tasks;
}

export function findTreeNode(root: FsTreeNode | null, targetPath: string): FsTreeNode | null {
  if (!root) return null;
  const cleaned = targetPath.replace(/^\/+|\/+$/g, "");
  if (root.path === cleaned) return root;
  if (!root.children) return null;
  for (const child of root.children) {
    if (child.path === cleaned) return child;
    if (child.type === "dir" && (cleaned === "" || cleaned.startsWith(`${child.path}/`))) {
      const hit = findTreeNode(child, cleaned);
      if (hit) return hit;
    }
  }
  return null;
}

export function parentDirOf(path: string): string {
  const cleaned = path.replace(/^\/+|\/+$/g, "");
  const idx = cleaned.lastIndexOf("/");
  return idx >= 0 ? cleaned.slice(0, idx) : "";
}

export function sliceLines(content: string, lineStart: number, lineEnd: number): string {
  const lines = content.split("\n");
  const s = Math.max(0, lineStart - 1);
  const e = Math.min(lines.length, Math.max(lineStart, lineEnd));
  return lines.slice(s, e).join("\n");
}

export function spliceLines(content: string, lineStart: number, lineEnd: number, replacement: string): string {
  const hadTrailingNewline = content.endsWith("\n");
  const lines = hadTrailingNewline ? content.slice(0, -1).split("\n") : content.split("\n");
  const s = Math.max(0, lineStart - 1);
  const e = Math.min(lines.length, Math.max(lineStart, lineEnd));
  const cleanReplacement = replacement.endsWith("\n") ? replacement.slice(0, -1) : replacement;
  const repLines = cleanReplacement.length > 0 ? cleanReplacement.split("\n") : [];
  const merged = [...lines.slice(0, s), ...repLines, ...lines.slice(e)];
  return merged.join("\n") + (hadTrailingNewline ? "\n" : "");
}

export function buildSubYamlIndex(data: InventoryPayload | null): {
  bySpecFile: Map<string, VirtualYamlItem[]>;
  singleEntityBySpecFile: Map<string, { entityKind: EntityKind; id: string; name: string }>;
  projectByDir: Map<string, Record<string, any>>;
  projectBySpecFile: Map<string, Record<string, any>>;
} {
  const bySpecFile = new Map<string, VirtualYamlItem[]>();
  const singleEntityBySpecFile = new Map<string, { entityKind: EntityKind; id: string; name: string }>();
  const projectByDir = new Map<string, Record<string, any>>();
  const projectBySpecFile = new Map<string, Record<string, any>>();

  if (!data) {
    return { bySpecFile, singleEntityBySpecFile, projectByDir, projectBySpecFile };
  }

  for (const a of data.accessories || []) {
    if (!a.spec_file) continue;
    const list = bySpecFile.get(a.spec_file) || [];
    list.push({
      id: a.id,
      name: a.name,
      entityKind: "accessory",
      specFile: a.spec_file,
      domain: a.domain || a.spec_file,
      status: a.status,
      category: a.category,
      lineStart: a.line_start,
      lineEnd: a.line_end,
      raw: a,
    });
    bySpecFile.set(a.spec_file, list);
  }

  for (const f of data.furniture || []) {
    if (!f.spec_file) continue;
    const list = bySpecFile.get(f.spec_file) || [];
    list.push({
      id: f.id,
      name: f.name,
      entityKind: "furniture",
      specFile: f.spec_file,
      domain: "Workshop Furniture",
      status: f.status,
      category: f.category,
      lineStart: f.line_start,
      lineEnd: f.line_end,
      raw: f,
    });
    bySpecFile.set(f.spec_file, list);
  }

  for (const m of data.machines || []) {
    if (m.spec_file) {
      singleEntityBySpecFile.set(m.spec_file, { entityKind: "machine", id: m.id, name: m.name });
    }
  }

  for (const r of data.rooms || []) {
    if (r.spec_file) {
      singleEntityBySpecFile.set(r.spec_file, { entityKind: "room", id: r.id, name: r.name });
    }
  }

  for (const p of data.projects || []) {
    if (p.dir_path) {
      projectByDir.set(p.dir_path, p);
      projectBySpecFile.set(`${p.dir_path}/project.yaml`, p);
    }
    if (p.spec_file) {
      projectBySpecFile.set(p.spec_file, p);
    }
  }

  return { bySpecFile, singleEntityBySpecFile, projectByDir, projectBySpecFile };
}
