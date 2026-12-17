import React from "react";
import {
  Box,
  CheckSquare,
  Cpu,
  Download,
  ExternalLink,
  File as FileIcon,
  FileCode2,
  Folder,
  FolderOpen,
  Home,
  Layers,
  ListTree,
  Package,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { FsReadResult, FsTreeNode, InventoryPayload } from "../../sdk/types";
import {
  type EntityKind,
  type ExplorerSelection,
  isCadPath,
  stripOsPrefix,
  isImagePath,
  type ParsedTask,
  parseMarkdownTasks,
  type Section,
  statusClass,
  type VirtualYamlItem,
} from "./types";

const REF_ID_RE = /\b([MAFRP]-\d{3})\b/g;

function formatKey(k: string): string {
  return k.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Render inline backtick `code` and **bold** spans cleanly in task checklists. */
function renderInlineMarkdown(text: string): React.ReactNode {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith("`") && tok.endsWith("`") && tok.length >= 2) {
      return (
        <code key={i} className="inline-code">
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith("**") && tok.endsWith("**") && tok.length >= 4) {
      return <strong key={i}>{tok.slice(2, -2)}</strong>;
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
}

/** Render scalar or structured YAML values cleanly, turning M-xxx/A-xxx/F-xxx/R-xxx/P-xxx into clickable chips. */
const SpecValue: React.FC<{
  value: any;
  onOpenId: (id: string) => void;
  depth?: number;
}> = ({ value, onOpenId, depth = 0 }) => {
  if (value === null || value === undefined || value === "") {
    return <span className="ws-card-sub">—</span>;
  }
  if (typeof value === "boolean") {
    return <span className={`badge ${value ? "badge-ok" : ""}`}>{value ? "Yes" : "No"}</span>;
  }
  if (typeof value === "number") {
    return <span className="mono">{value}</span>;
  }
  if (typeof value === "string") {
    if (/^https?:\/\//i.test(value)) {
      return (
        <a href={value} target="_blank" rel="noopener noreferrer" className="spec-url">
          {value} <ExternalLink size={11} style={{ verticalAlign: "middle" }} />
        </a>
      );
    }
    const parts = value.split(REF_ID_RE);
    if (parts.length > 1) {
      return (
        <span>
          {parts.map((part, idx) =>
            /^[MAFRP]-\d{3}$/.test(part) ? (
              <button
                key={idx}
                className="inline-ref-chip"
                onClick={() => onOpenId(part)}
              >
                {part}
              </button>
            ) : (
              <React.Fragment key={idx}>{part}</React.Fragment>
            )
          )}
        </span>
      );
    }
    return <span style={{ whiteSpace: "pre-wrap" }}>{value}</span>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="ws-card-sub">[]</span>;
    const allPrimitive = value.every((v) => v === null || ["string", "number", "boolean"].includes(typeof v));
    if (allPrimitive) {
      return (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
          {value.map((item, idx) => {
            const s = String(item);
            if (/^[MAFRP]-\d{3}$/.test(s)) {
              return (
                <button key={idx} className="inline-ref-chip" onClick={() => onOpenId(s)}>
                  {s}
                </button>
              );
            }
            return (
              <span key={idx} className="badge mono">
                {s}
              </span>
            );
          })}
        </div>
      );
    }
    return (
      <div className="spec-nested-list">
        {value.map((item, idx) => (
          <div key={idx} className="spec-nested-card">
            <SpecValue value={item} onOpenId={onOpenId} depth={depth + 1} />
          </div>
        ))}
      </div>
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (entries.length === 0) return <span className="ws-card-sub">{"{}"}</span>;
    return (
      <dl className={`spec-dl ${depth > 0 ? "nested" : ""}`}>
        {entries.map(([k, v]) => (
          <div key={k} className="spec-dl-row">
            <dt>{formatKey(k)}</dt>
            <dd>
              <SpecValue value={v} onOpenId={onOpenId} depth={depth + 1} />
            </dd>
          </div>
        ))}
      </dl>
    );
  }
  return <span>{String(value)}</span>;
};

/* ============================================================================
   1. Section Overview (Projects / Machines / Parts / Furniture / Rooms)
   ============================================================================ */

interface SectionOverviewProps {
  section: Section;
  inventory: InventoryPayload;
  query: string;
  statusFilter: string;
  domainFilter: string;
  onStatusFilter: (v: string) => void;
  onDomainFilter: (v: string) => void;
  onSelect: (sel: ExplorerSelection) => void;
}

export const SectionOverview: React.FC<SectionOverviewProps> = ({
  section,
  inventory,
  query,
  statusFilter,
  domainFilter,
  onStatusFilter,
  onDomainFilter,
  onSelect,
}) => {
  const q = query.trim().toLowerCase();
  const domains = [...new Set((inventory.accessories || []).map((a) => a.spec_file).filter(Boolean))] as string[];

  if (section === "projects") {
    const list = (inventory.projects || []).filter((p) => !q || JSON.stringify(p).toLowerCase().includes(q));
    return (
      <div className="card-grid">
        {list.map((p) => {
          const tasks = parseMarkdownTasks(p.tasks_md || "");
          const doneTasks = tasks.filter((t) => t.checked).length;
          const cadCount = (p.files || []).filter((f: any) => isCadPath(f.name)).length;
          return (
            <article key={p.id} className="ws-card" onClick={() => onSelect({ kind: "project", projectId: p.id })}>
              <div className="ws-card-head">
                <span className="badge badge-id">{p.id}</span>
                <span className={`badge ${statusClass(p.status)}`}>{p.status || "active"}</span>
              </div>
              <h3 className="ws-card-title">{p.title || p.name}</h3>
              {p.details?.summary && <div className="ws-card-sub">{p.details.summary}</div>}
              <div className="ws-card-tags">
                <span className="badge">{(p.files || []).length} files</span>
                {cadCount > 0 && <span className="badge badge-info">{cadCount} CAD</span>}
                {tasks.length > 0 && (
                  <span className="badge">
                    Tasks {doneTasks}/{tasks.length}
                  </span>
                )}
                {(p.details?.machine_refs || []).map((m: string) => (
                  <span key={m} className="badge mono">
                    {m}
                  </span>
                ))}
              </div>
            </article>
          );
        })}
      </div>
    );
  }

  if (section === "machines") {
    const list = (inventory.machines || []).filter((m) => !q || JSON.stringify(m).toLowerCase().includes(q));
    return (
      <div className="card-grid">
        {list.map((m) => {
          const ip = m.details?.network?.ip;
          const hasMoonraker = Boolean(
            m.details?.network?.moonraker_api || m.details?.network?.live_query_script
          );
          return (
            <article
              key={m.id}
              className="ws-card"
              onClick={() => onSelect({ kind: "entity", entityKind: "machine", id: m.id })}
            >
              <div className="ws-card-head">
                <span className="badge badge-id">{m.id}</span>
                <span className={`badge ${statusClass(m.status)}`}>{m.status}</span>
              </div>
              <h3 className="ws-card-title">{m.name}</h3>
              <div className="ws-card-sub">{m.category}</div>
              <div className="ws-card-tags">
                {ip && <span className="badge mono">IP: {ip}</span>}
                {hasMoonraker && <span className="badge badge-info">Live Moonraker</span>}
                {m.spec_file && <span className="badge mono">{m.spec_file.split("/").pop()}</span>}
              </div>
            </article>
          );
        })}
      </div>
    );
  }

  if (section === "accessories") {
    const list = (inventory.accessories || []).filter((a) => {
      if (statusFilter !== "all" && a.status !== statusFilter) return false;
      if (domainFilter !== "all" && a.spec_file !== domainFilter) return false;
      if (q && !JSON.stringify(a).toLowerCase().includes(q)) return false;
      return true;
    });
    return (
      <>
        <div className="overview-filter-bar">
          <select className="select" value={statusFilter} onChange={(e) => onStatusFilter(e.target.value)}>
            <option value="all">All statuses</option>
            <option value="in_stock">In Stock</option>
            <option value="partial_stock">Partial</option>
            <option value="mounted">Mounted</option>
            <option value="installed">Installed</option>
            <option value="available">Available</option>
          </select>
          <select className="select" value={domainFilter} onChange={(e) => onDomainFilter(e.target.value)}>
            <option value="all">All YAML collections ({domains.length})</option>
            {domains.map((d) => (
              <option key={d} value={d}>
                {d.replace("specs/accessories/", "")}
              </option>
            ))}
          </select>
          <span className="ws-card-sub" style={{ marginLeft: "auto" }}>
            {list.length} items
          </span>
        </div>
        <div className="card-grid">
          {list.map((a) => {
            const qty = a.stock?.quantity ? `${a.stock.quantity} ${a.stock.unit || ""}`.trim() : "";
            return (
              <article
                key={a.id}
                className="ws-card"
                onClick={() => onSelect({ kind: "entity", entityKind: "accessory", id: a.id })}
              >
                <div className="ws-card-head">
                  <span className="badge badge-id">{a.id}</span>
                  <span className={`badge ${statusClass(a.status)}`}>{a.status}</span>
                </div>
                <h3 className="ws-card-title">{a.name}</h3>
                <div className="ws-card-sub">
                  {a.category} · {a.spec_file?.split("/").pop()}
                </div>
                <div className="ws-card-tags">
                  {qty && <span className="badge">{qty}</span>}
                  {a.machine_ref && <span className="badge mono">{a.machine_ref}</span>}
                  {a.source?.asin && <span className="badge mono">ASIN: {a.source.asin}</span>}
                  {a.stock?.hardware_issue && <span className="badge badge-err">Hardware Issue</span>}
                </div>
              </article>
            );
          })}
        </div>
      </>
    );
  }

  if (section === "furniture") {
    const list = (inventory.furniture || []).filter((f) => !q || JSON.stringify(f).toLowerCase().includes(q));
    return (
      <div className="card-grid">
        {list.map((f) => {
          const dims = f.details?.dimensions_mm;
          const dimStr =
            dims && dims.width && dims.depth
              ? `${dims.width} × ${dims.depth}${dims.height ? ` × ${dims.height}` : ""} mm`
              : "";
          return (
            <article
              key={f.id}
              className="ws-card"
              onClick={() => onSelect({ kind: "entity", entityKind: "furniture", id: f.id })}
            >
              <div className="ws-card-head">
                <span className="badge badge-id">{f.id}</span>
                <span className={`badge ${statusClass(f.status)}`}>{f.status || "in_place"}</span>
              </div>
              <h3 className="ws-card-title">{f.name}</h3>
              <div className="ws-card-sub">{f.category}</div>
              <div className="ws-card-tags">
                {dimStr && <span className="badge mono">{dimStr}</span>}
                {f.details?.placement?.wall && <span className="badge">Wall: {f.details.placement.wall}</span>}
                {f.room_ref && <span className="badge mono">{f.room_ref}</span>}
              </div>
            </article>
          );
        })}
      </div>
    );
  }

  // rooms
  const list = (inventory.rooms || []).filter((r) => !q || JSON.stringify(r).toLowerCase().includes(q));
  return (
    <div className="card-grid">
      {list.map((r) => {
        const d = r.details?.dimensions_mm;
        const dimStr = d ? `${(d.length / 1000).toFixed(2)} × ${(d.width / 1000).toFixed(2)} m` : "";
        const areaStr = d ? `${((d.length * d.width) / 1e6).toFixed(1)} m²` : "";
        return (
          <article
            key={r.id}
            className="ws-card"
            onClick={() => onSelect({ kind: "entity", entityKind: "room", id: r.id })}
          >
            <div className="ws-card-head">
              <span className="badge badge-id">{r.id}</span>
              <span className={`badge ${statusClass(r.status)}`}>{r.status || "active"}</span>
            </div>
            <h3 className="ws-card-title">{r.name}</h3>
            <div className="ws-card-sub">{r.category || "Workshop Space"}</div>
            <div className="ws-card-tags">
              {dimStr && <span className="badge mono">{dimStr}</span>}
              {areaStr && <span className="badge mono">{areaStr}</span>}
              {r.spec_file && <span className="badge mono">{r.spec_file.split("/").pop()}</span>}
            </div>
          </article>
        );
      })}
    </div>
  );
};

/* ============================================================================
   2. Multi-Item YAML Collection View (clicking electronics.yaml / workshop-furniture.yaml)
   ============================================================================ */

interface YamlCollectionViewProps {
  specFile: string;
  items: VirtualYamlItem[];
  query: string;
  onSelectEntity: (entityKind: EntityKind, id: string) => void;
  onOpenSource: () => void;
}

export const YamlCollectionView: React.FC<YamlCollectionViewProps> = ({
  specFile,
  items,
  query,
  onSelectEntity,
  onOpenSource,
}) => {
  const q = query.trim().toLowerCase();
  const domain = items[0]?.domain || specFile.split("/").pop() || specFile;
  const filtered = items.filter(
    (it) =>
      !q ||
      it.id.toLowerCase().includes(q) ||
      it.name.toLowerCase().includes(q) ||
      JSON.stringify(it.raw).toLowerCase().includes(q)
  );

  return (
    <div className="project-detail">
      <div className="collection-hero">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <ListTree size={16} color="var(--accent)" />
            <h2 style={{ margin: 0, fontSize: 16 }}>{domain}</h2>
            <span className="badge">{items.length} items in YAML</span>
          </div>
          <div className="ws-card-sub mono" style={{ marginTop: 4 }}>
            {specFile}
          </div>
        </div>
        <button className="btn" onClick={onOpenSource}>
          <FileCode2 size={14} /> Edit Full YAML
        </button>
      </div>

      <div className="card-grid">
        {filtered.map((it) => {
          const qty = it.raw?.stock?.quantity ? `${it.raw.stock.quantity} ${it.raw.stock.unit || ""}`.trim() : "";
          const dims = it.raw?.details?.dimensions_mm;
          const dimStr =
            dims && dims.width && dims.depth
              ? `${dims.width} × ${dims.depth}${dims.height ? ` × ${dims.height}` : ""} mm`
              : "";
          return (
            <article
              key={it.id}
              className="ws-card"
              onClick={() => onSelectEntity(it.entityKind, it.id)}
            >
              <div className="ws-card-head">
                <span className="badge badge-id">{it.id}</span>
                <span className={`badge ${statusClass(it.status)}`}>{it.status || "active"}</span>
              </div>
              <h3 className="ws-card-title">{it.name}</h3>
              {it.category && <div className="ws-card-sub">{it.category}</div>}
              <div className="ws-card-tags">
                {qty && <span className="badge">{qty}</span>}
                {dimStr && <span className="badge mono">{dimStr}</span>}
                {it.raw?.machine_ref && <span className="badge mono">{it.raw.machine_ref}</span>}
                {it.raw?.room_ref && <span className="badge mono">{it.raw.room_ref}</span>}
                {it.lineStart && (
                  <span className="badge mono">
                    L{it.lineStart}–{it.lineEnd}
                  </span>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
};

/* ============================================================================
   3. Single Entity Detail View (M-xxx, A-xxx, F-xxx, R-xxx)
   ============================================================================ */

interface EntityDetailViewProps {
  entityKind: EntityKind;
  entity: Record<string, any>;
  liveTelemetry: { loading: boolean; online?: boolean; live?: any; error?: string } | null;
  onRefreshLive?: () => void;
  onOpenId: (id: string) => void;
  onEditItemYaml?: () => void;
  onEditFullYaml?: () => void;
}

export const EntityDetailView: React.FC<EntityDetailViewProps> = ({
  entityKind,
  entity,
  liveTelemetry,
  onRefreshLive,
  onOpenId,
  onEditItemYaml,
  onEditFullYaml,
}) => {
  const rawDetails =
    entityKind === "accessory"
      ? entity.raw || {}
      : entity.details || {};

  const url = entity.source?.url || rawDetails?.source?.url;
  const notes = entity.notes || rawDetails?.notes;
  const stock = entity.stock || rawDetails?.stock;
  const isMultiYaml = Boolean(entity.line_start && entity.line_end);

  // Build ordered detail sections excluding already-highlighted top fields
  const excludedTopKeys = new Set(["id", "name", "category", "status", "notes"]);
  const remainingEntries = Object.entries(rawDetails).filter(
    ([k, v]) => !excludedTopKeys.has(k) && v !== null && v !== undefined && v !== ""
  );

  const icon =
    entityKind === "machine" ? (
      <Cpu size={16} color="var(--accent)" />
    ) : entityKind === "accessory" ? (
      <Package size={16} color="var(--accent)" />
    ) : entityKind === "furniture" ? (
      <Wrench size={16} color="var(--accent)" />
    ) : (
      <Home size={16} color="var(--accent)" />
    );

  return (
    <div className="project-detail">
      {/* Header Card */}
      <div className="project-section">
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {icon}
              <span className="badge badge-id">{entity.id}</span>
              {entity.status && <span className={`badge ${statusClass(entity.status)}`}>{entity.status}</span>}
              {entity.category && <span className="badge">{entity.category}</span>}
              {entity.machine_ref && (
                <button className="inline-ref-chip" onClick={() => onOpenId(entity.machine_ref)}>
                  {entity.machine_ref}
                </button>
              )}
              {entity.room_ref && (
                <button className="inline-ref-chip" onClick={() => onOpenId(entity.room_ref)}>
                  {entity.room_ref}
                </button>
              )}
            </div>
            <h2 style={{ margin: "8px 0 0", fontSize: 18 }}>{entity.name}</h2>
            {entity.spec_file && (
              <div className="ws-card-sub mono" style={{ marginTop: 4 }}>
                {entity.spec_file}
                {isMultiYaml ? ` : L${entity.line_start}–${entity.line_end}` : ""}
              </div>
            )}
          </div>
          <div className="plugin-toolbar-group">
            {url && (
              <a className="btn" href={url} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={13} /> Product Page
              </a>
            )}
            {isMultiYaml && onEditItemYaml && (
              <button className="btn btn-primary" onClick={onEditItemYaml}>
                <FileCode2 size={14} /> Edit Item YAML
              </button>
            )}
            {onEditFullYaml && (
              <button className={`btn ${isMultiYaml ? "" : "btn-primary"}`} onClick={onEditFullYaml}>
                <FileCode2 size={14} /> {isMultiYaml ? "Full File" : "Edit YAML"}
              </button>
            )}
          </div>
        </div>

        {notes && (
          <p style={{ margin: "12px 0 0", color: "var(--text-primary)", whiteSpace: "pre-wrap" }}>{notes}</p>
        )}

        {stock && Object.keys(stock).length > 0 && (
          <div className="ws-card-tags" style={{ marginTop: 10 }}>
            {stock.quantity !== undefined && (
              <span className="badge badge-ok">
                Qty: {stock.quantity} {stock.unit || ""}
              </span>
            )}
            {stock.condition && <span className="badge">Condition: {stock.condition}</span>}
            {stock.hardware_issue && <span className="badge badge-err">Hardware Issue: {String(stock.hardware_issue)}</span>}
          </div>
        )}
      </div>

      {/* Live Moonraker Telemetry (for enabled machines) */}
      {liveTelemetry && (
        <div className="project-section">
          <h3>
            <span>Live Moonraker Telemetry</span>
            {onRefreshLive && (
              <button className="btn btn-ghost" style={{ padding: "2px 8px", fontSize: 11.5 }} onClick={onRefreshLive}>
                <RefreshCw size={12} /> Refresh
              </button>
            )}
          </h3>
          {liveTelemetry.loading ? (
            <div className="ws-card-sub">Querying printer...</div>
          ) : liveTelemetry.online ? (
            <SpecValue value={liveTelemetry.live} onOpenId={onOpenId} />
          ) : (
            <div className="ws-card-sub">
              Printer offline — showing <code>last_live_snapshot</code> from YAML below.
            </div>
          )}
        </div>
      )}

      {/* Structured Spec Sections */}
      {remainingEntries.length > 0 && (
        <div className="project-section">
          <h3>Specifications &amp; Metadata</h3>
          <dl className="spec-dl">
            {remainingEntries.map(([k, v]) => (
              <div key={k} className="spec-dl-row">
                <dt>{formatKey(k)}</dt>
                <dd>
                  <SpecValue value={v} onOpenId={onOpenId} />
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
};

/* ============================================================================
   4. Project Detail View (inline files open right in Explorer!)
   ============================================================================ */

interface ProjectDetailViewProps {
  project: Record<string, any>;
  onOpenId: (id: string) => void;
  onOpenFileInline: (path: string, edit?: boolean) => void;
  onOpenCad: (path: string) => void;
  onToggleTask: (project: Record<string, any>, task: ParsedTask) => void;
}

export const ProjectDetailView: React.FC<ProjectDetailViewProps> = ({
  project,
  onOpenId,
  onOpenFileInline,
  onOpenCad,
  onToggleTask,
}) => {
  const tasks = parseMarkdownTasks(project.tasks_md || "");
  const specFile = project.spec_file?.endsWith(".yaml")
    ? project.spec_file
    : project.dir_path
      ? `${project.dir_path}/project.yaml`
      : null;

  return (
    <div className="project-detail">
      <div className="project-section">
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
          <div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Layers size={16} color="var(--accent)" />
              <span className="badge badge-id">{project.id}</span>
              <span className={`badge ${statusClass(project.status)}`}>{project.status || "active"}</span>
            </div>
            <h2 style={{ margin: "8px 0 0", fontSize: 18 }}>{project.title || project.name}</h2>
            {project.dir_path && (
              <div className="ws-card-sub mono" style={{ marginTop: 4 }}>
                {project.dir_path}/
              </div>
            )}
          </div>
          <div className="plugin-toolbar-group">
            {specFile && (
              <button className="btn" onClick={() => onOpenFileInline(specFile, true)}>
                <FileCode2 size={14} /> Edit project.yaml
              </button>
            )}
          </div>
        </div>

        {project.details?.summary && (
          <p style={{ margin: "12px 0 0", color: "var(--text-primary)" }}>{project.details.summary}</p>
        )}

        {((project.details?.machine_refs || []).length > 0 ||
          (project.details?.accessory_refs || []).length > 0) && (
          <div className="ws-card-tags" style={{ marginTop: 12 }}>
            {(project.details?.machine_refs || []).map((ref: string) => (
              <button key={ref} className="btn" style={{ padding: "3px 8px", fontSize: 12 }} onClick={() => onOpenId(ref)}>
                <Cpu size={12} /> {ref}
              </button>
            ))}
            {(project.details?.accessory_refs || []).map((ref: string) => (
              <button key={ref} className="btn" style={{ padding: "3px 8px", fontSize: 12 }} onClick={() => onOpenId(ref)}>
                <Package size={12} /> {ref}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Interactive Tasks Checklist */}
      {project.tasks_path && (
        <div className="project-section">
          <h3>
            <span>Tasks (tasks.md)</span>
            <button
              className="btn btn-ghost"
              style={{ padding: "2px 8px", fontSize: 11.5 }}
              onClick={() => onOpenFileInline(project.tasks_path, true)}
            >
              <FileCode2 size={12} /> Edit Markdown
            </button>
          </h3>
          {!tasks.length ? (
            <pre className="ws-pre">{project.tasks_md || "(empty)"}</pre>
          ) : (
            <div>
              {tasks.map((t) => (
                <label key={t.lineIndex} className={`task-item ${t.checked ? "done" : ""}`}>
                  <input type="checkbox" checked={t.checked} onChange={() => onToggleTask(project, t)} />
                  <span>{renderInlineMarkdown(t.text)}</span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Project Files */}
      <div className="project-section">
        <h3>
          <span>Project Files ({(project.files || []).length})</span>
        </h3>
        {(project.files || []).length === 0 ? (
          <div className="ws-card-sub">No files in this project folder yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {(project.files || []).map((f: any) => {
              const cad = isCadPath(f.name);
              return (
                <div
                  key={f.path}
                  className="file-row"
                  onClick={() => (cad ? onOpenCad(f.path) : onOpenFileInline(f.path))}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    {cad ? <Box size={15} color="var(--accent)" /> : <FileCode2 size={15} color="var(--text-muted)" />}
                    <span className="mono" style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {f.rel_path}
                    </span>
                  </div>
                  <div className="plugin-toolbar-group">
                    <span className="ws-card-sub mono">{(f.size / 1024).toFixed(1)} KB</span>
                    {cad ? (
                      <button
                        className="btn btn-primary"
                        style={{ padding: "3px 8px", fontSize: 11.5 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenCad(f.path);
                        }}
                      >
                        Open in 3D
                      </button>
                    ) : (
                      <button
                        className="btn"
                        style={{ padding: "3px 8px", fontSize: 11.5 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenFileInline(f.path, true);
                        }}
                      >
                        Edit
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
   5. Directory Listing View
   ============================================================================ */

interface DirectoryViewProps {
  node: FsTreeNode;
  bySpecFile: Map<string, VirtualYamlItem[]>;
  onSelect: (sel: ExplorerSelection) => void;
  onOpenCad: (path: string) => void;
}

export const DirectoryView: React.FC<DirectoryViewProps> = ({ node, bySpecFile, onSelect, onOpenCad }) => {
  const children = node.children || [];
  const isOsDir = node.root === "os" || node.path === "@os" || node.path.startsWith("@os/");
  const dirLabel = isOsDir
    ? stripOsPrefix(node.path)
      ? `Workshop OS /${stripOsPrefix(node.path)}`
      : "Workshop OS"
    : `/${node.path || "workshop-data"}`;
  return (
    <div className="project-detail">
      <div className="project-section">
        <h3>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <FolderOpen size={14} color="var(--accent)" /> {dirLabel}
          </span>
          <span className="ws-card-sub">{children.length} entries</span>
        </h3>
        {children.length === 0 ? (
          <div className="ws-card-sub">Empty directory.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {children.map((child) => {
              const isDir = child.type === "dir";
              const cad = !isDir && isCadPath(child.path);
              const virtualCount = !isDir ? bySpecFile.get(child.path)?.length || 0 : 0;
              return (
                <div
                  key={child.path}
                  className="file-row"
                  onClick={() => onSelect(isDir ? { kind: "dir", path: child.path } : { kind: "file", path: child.path })}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    {isDir ? (
                      <Folder size={15} color="var(--accent)" />
                    ) : cad ? (
                      <Box size={15} color="var(--accent)" />
                    ) : virtualCount > 0 ? (
                      <ListTree size={15} color="var(--accent)" />
                    ) : (
                      <FileIcon size={14} color="var(--text-muted)" />
                    )}
                    <span className="mono" style={{ fontSize: 12.5 }}>
                      {child.name}
                      {isDir ? "/" : ""}
                    </span>
                    {virtualCount > 0 && <span className="badge">{virtualCount} items</span>}
                  </div>
                  <div className="plugin-toolbar-group">
                    {!isDir && child.size !== undefined && (
                      <span className="ws-card-sub mono">{(child.size / 1024).toFixed(1)} KB</span>
                    )}
                    {cad && (
                      <button
                        className="btn btn-primary"
                        style={{ padding: "3px 8px", fontSize: 11.5 }}
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenCad(child.path);
                        }}
                      >
                        Open in 3D
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
   6. Interactive Markdown Tasks / Binary Preview View
   ============================================================================ */

interface FileRichPreviewProps {
  file: FsReadResult;
  onToggleMarkdownTask?: (task: ParsedTask) => void;
  onOpenCad: (path: string) => void;
  onEditSource: () => void;
}

export const FileRichPreview: React.FC<FileRichPreviewProps> = ({
  file,
  onToggleMarkdownTask,
  onOpenCad,
  onEditSource,
}) => {
  if (file.binary) {
    return (
      <div className="empty-state">
        {isImagePath(file.path) ? (
          <img
            src={hostApi.fs.rawUrl(file.path)}
            alt={file.name}
            style={{ maxWidth: "100%", maxHeight: "68vh", borderRadius: 10, border: "1px solid var(--border-subtle)" }}
          />
        ) : (
          <>
            <FileIcon size={32} />
            <strong>{file.name}</strong>
            <span className="ws-card-sub">
              Binary file ({file.mime}, {(file.size / 1024).toFixed(1)} KB)
            </span>
            <div className="plugin-toolbar-group">
              {isCadPath(file.path) && (
                <button className="btn btn-primary" onClick={() => onOpenCad(file.path)}>
                  <Box size={14} /> Open in SolidCraft 3D
                </button>
              )}
              <a className="btn" href={hostApi.fs.rawUrl(file.path)} download={file.name}>
                <Download size={14} /> Download
              </a>
            </div>
          </>
        )}
      </div>
    );
  }

  // Markdown with checkboxes -> interactive checklist view
  const tasks = parseMarkdownTasks(file.content || "");
  if (tasks.length > 0 && onToggleMarkdownTask) {
    return (
      <div className="project-detail">
        <div className="project-section">
          <h3>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <CheckSquare size={14} color="var(--green)" /> Checklist ({tasks.filter((t) => t.checked).length}/{tasks.length})
            </span>
            <button className="btn btn-ghost" style={{ padding: "2px 8px", fontSize: 11.5 }} onClick={onEditSource}>
              <FileCode2 size={12} /> Edit Markdown
            </button>
          </h3>
          <div>
            {tasks.map((t) => (
              <label key={t.lineIndex} className={`task-item ${t.checked ? "done" : ""}`}>
                <input type="checkbox" checked={t.checked} onChange={() => onToggleMarkdownTask(t)} />
                <span>{renderInlineMarkdown(t.text)}</span>
              </label>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return null;
};
