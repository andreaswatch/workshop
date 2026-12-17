import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Box,
  Cpu,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Home,
  Layers,
  Package,
  RefreshCw,
  Search,
  Wrench,
  X,
} from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { InventoryPayload, PluginProps } from "../../sdk/types";

type Section = "projects" | "accessories" | "machines" | "furniture" | "rooms";

function statusClass(status?: string): string {
  const s = (status || "").toLowerCase();
  if (["in_stock", "available", "operational", "active", "completed", "in_place"].includes(s)) return "badge-ok";
  if (["partial_stock", "in_progress", "planned", "draft"].includes(s)) return "badge-warn";
  if (["mounted", "installed"].includes(s)) return "badge-info";
  if (["broken", "error", "out_of_stock"].includes(s)) return "badge-err";
  return "";
}

interface ParsedTask {
  lineIndex: number;
  checked: boolean;
  text: string;
}

function parseMarkdownTasks(md: string): ParsedTask[] {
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

export const WorkshopPlugin: React.FC<PluginProps> = ({ host, panelId }) => {
  const [data, setData] = useState<InventoryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [section, setSection] = useState<Section>("projects");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [domainFilter, setDomainFilter] = useState("all");
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [detailModal, setDetailModal] = useState<{
    id: string;
    title: string;
    specFile?: string;
    url?: string;
    notes?: string;
    machineIdForLive?: string;
    raw: any;
  } | null>(null);
  const [liveTelemetry, setLiveTelemetry] = useState<{ loading: boolean; online?: boolean; live?: any; error?: string } | null>(null);

  const loadInventory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const inv = await hostApi.fetchInventory();
      setData(inv);
    } catch (err: any) {
      setError(err?.message || "Failed to load workshop inventory");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadInventory();
  }, [loadInventory]);

  // Refresh inventory automatically when YAML or tasks change
  useEffect(() => {
    return host.subscribeFsChange((ev) => {
      if (ev.path.endsWith(".yaml") || ev.path.endsWith(".yml") || ev.path.endsWith("tasks.md")) {
        loadInventory();
      }
    });
  }, [host, loadInventory]);

  // Report current navigation context to AI sidebar
  useEffect(() => {
    const summary = selectedProjectId ? `Project ${selectedProjectId}` : `Workshop · ${section}`;
    host.setContextMeta(panelId, { summary });
  }, [host, panelId, section, selectedProjectId]);

  const openMachineLive = useCallback(async (machineId: string) => {
    setLiveTelemetry({ loading: true });
    try {
      const res = await hostApi.fetchSnapmakerLive(machineId);
      setLiveTelemetry({ loading: false, ...res });
    } catch (err: any) {
      setLiveTelemetry({ loading: false, online: false, error: err?.message });
    }
  }, []);

  const openItemById = useCallback(
    (id: string): boolean => {
      if (!data) return false;
      const needle = id.toUpperCase();
      const proj = data.projects.find((p) => String(p.id).toUpperCase() === needle);
      if (proj) {
        setSection("projects");
        setSelectedProjectId(proj.id);
        return true;
      }
      const machine = data.machines.find((m) => String(m.id).toUpperCase() === needle);
      if (machine) {
        setSection("machines");
        const hasMoonraker = Boolean(
          machine.details?.network?.moonraker_api || machine.details?.network?.live_query_script
        );
        setDetailModal({
          id: machine.id,
          title: machine.name,
          specFile: machine.spec_file,
          machineIdForLive: hasMoonraker ? machine.id : undefined,
          raw: machine.details,
        });
        if (hasMoonraker) openMachineLive(machine.id);
        else setLiveTelemetry(null);
        return true;
      }
      const acc = data.accessories.find((a) => String(a.id).toUpperCase() === needle);
      if (acc) {
        setSection("accessories");
        setDetailModal({
          id: acc.id,
          title: acc.name,
          specFile: acc.spec_file,
          url: acc.source?.url,
          notes: acc.notes,
          raw: acc.raw,
        });
        setLiveTelemetry(null);
        return true;
      }
      const furn = (data.furniture || []).find((f) => String(f.id).toUpperCase() === needle);
      if (furn) {
        setSection("furniture");
        setDetailModal({
          id: furn.id,
          title: furn.name,
          specFile: furn.spec_file,
          notes: furn.details?.notes,
          raw: furn.details,
        });
        setLiveTelemetry(null);
        return true;
      }
      const room = (data.rooms || []).find((r) => String(r.id).toUpperCase() === needle);
      if (room) {
        setSection("rooms");
        setDetailModal({
          id: room.id,
          title: room.name,
          specFile: room.spec_file,
          raw: room.details,
        });
        setLiveTelemetry(null);
        return true;
      }
      return false;
    },
    [data, openMachineLive]
  );

  // Register AI agent actions
  useEffect(() => {
    return host.registerActionHandler("workshop", async (action, params) => {
      switch (action) {
        case "set_section": {
          const sec = String(params.section || "projects") as Section;
          if (!["projects", "accessories", "machines", "furniture", "rooms"].includes(sec)) {
            throw new Error(`Invalid workshop section '${sec}'`);
          }
          setSelectedProjectId(null);
          setSection(sec);
          return { ok: true, section: sec };
        }
        case "search":
          setQuery(String(params.query ?? ""));
          return { ok: true, query: String(params.query ?? "") };
        case "filter":
          if (params.status !== undefined) setStatusFilter(String(params.status));
          if (params.domain !== undefined) setDomainFilter(String(params.domain));
          return { ok: true };
        case "open_project": {
          const pid = String(params.id || "");
          setSection("projects");
          setSelectedProjectId(pid || null);
          return { ok: true, project_id: pid };
        }
        case "open_item": {
          const id = String(params.id || "");
          const found = openItemById(id);
          if (!found) throw new Error(`Workshop item '${id}' not found`);
          return { ok: true, id };
        }
        case "refresh":
          await loadInventory();
          return { ok: true };
        default:
          throw new Error(`Unknown workshop action: ${action}`);
      }
    });
  }, [host, loadInventory, openItemById]);

  const domains = useMemo(() => {
    if (!data) return [];
    return [...new Set(data.accessories.map((a) => a.spec_file).filter(Boolean))] as string[];
  }, [data]);

  const selectedProject = useMemo(() => {
    if (!data || !selectedProjectId) return null;
    return data.projects.find((p) => p.id === selectedProjectId) || null;
  }, [data, selectedProjectId]);

  const toggleProjectTask = async (proj: any, task: ParsedTask) => {
    if (!proj.tasks_path) return;
    const lines = String(proj.tasks_md || "").split("\n");
    const line = lines[task.lineIndex];
    if (!line) return;
    lines[task.lineIndex] = task.checked
      ? line.replace(/\[[xX]\]/, "[ ]")
      : line.replace(/\[ \]/, "[x]");
    const nextMd = lines.join("\n");
    try {
      await hostApi.fs.write(proj.tasks_path, nextMd);
      host.notify(`Updated task in ${proj.id}`, "success");
      await loadInventory();
    } catch (err: any) {
      host.notify(`Failed to save tasks.md: ${err.message}`, "error");
    }
  };

  const q = query.trim().toLowerCase();

  return (
    <div className="plugin-root">
      {/* Top Section Tabs + Search */}
      <div className="plugin-toolbar">
        <div className="ws-tabs" role="tablist">
          {(
            [
              ["projects", "Projects", data?.counts.projects, Layers],
              ["machines", "Machines", data?.counts.machines, Cpu],
              ["accessories", "Parts", data?.counts.accessories, Package],
              ["furniture", "Furniture", data?.counts.furniture, Wrench],
              ["rooms", "Rooms", data?.counts.rooms, Home],
            ] as const
          ).map(([key, label, count, Icon]) => (
            <button
              key={key}
              id={`ws-tab-${key}`}
              className={`ws-tab ${section === key ? "active" : ""}`}
              onClick={() => {
                setSection(key);
                setSelectedProjectId(null);
              }}
            >
              <Icon size={14} />
              <span>{label}</span>
              {count !== undefined && <span className="ws-tab-count">{count}</span>}
            </button>
          ))}
        </div>

        <div className="plugin-toolbar-group">
          <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
            <Search size={14} style={{ position: "absolute", left: 10, color: "var(--text-muted)", pointerEvents: "none" }} />
            <input
              id="ws-search-input"
              className="input"
              type="search"
              placeholder="Search ID, name, specs..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              style={{ paddingLeft: 30, width: 200 }}
            />
          </div>
          {section === "accessories" && (
            <>
              <select className="select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                <option value="all">All statuses</option>
                <option value="in_stock">In Stock</option>
                <option value="partial_stock">Partial</option>
                <option value="mounted">Mounted</option>
                <option value="installed">Installed</option>
                <option value="available">Available</option>
              </select>
              <select className="select" value={domainFilter} onChange={(e) => setDomainFilter(e.target.value)}>
                <option value="all">All categories</option>
                {domains.map((d) => (
                  <option key={d} value={d}>
                    {d.replace("specs/accessories/", "").replace(".yaml", "")}
                  </option>
                ))}
              </select>
            </>
          )}
          <button className="btn btn-ghost btn-icon" title="Reload inventory" onClick={loadInventory}>
            <RefreshCw size={14} />
          </button>
        </div>
      </div>

      {/* Main Scrollable Content */}
      <div className="plugin-scroll">
        {loading && !data && <div className="empty-state">Loading workshop specs...</div>}
        {error && <div className="empty-state" style={{ color: "#fca5a5" }}>{error}</div>}

        {/* PROJECTS VIEW */}
        {data && section === "projects" && !selectedProject && (
          <div className="card-grid">
            {data.projects
              .filter((p) => !q || JSON.stringify(p).toLowerCase().includes(q))
              .map((p) => {
                const tasks = parseMarkdownTasks(p.tasks_md || "");
                const doneTasks = tasks.filter((t) => t.checked).length;
                const cadCount = (p.files || []).filter((f: any) =>
                  [".sc", ".step", ".stp", ".igs", ".iges", ".stl", ".glb", ".gltf", ".3mf", ".obj"].includes(f.ext) ||
                  f.name.toLowerCase().endsWith(".sc.json")
                ).length;
                return (
                  <article
                    key={p.id}
                    className="ws-card"
                    onClick={() => setSelectedProjectId(p.id)}
                  >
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
        )}

        {/* PROJECT DETAIL VIEW */}
        {data && section === "projects" && selectedProject && (
          <div className="project-detail">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                <button className="btn" onClick={() => setSelectedProjectId(null)}>
                  <ArrowLeft size={14} />
                  <span>All Projects</span>
                </button>
                <span className="badge badge-id">{selectedProject.id}</span>
                <h2 style={{ margin: 0, fontSize: 17 }}>{selectedProject.title || selectedProject.name}</h2>
                <span className={`badge ${statusClass(selectedProject.status)}`}>
                  {selectedProject.status || "active"}
                </span>
              </div>
              <div className="plugin-toolbar-group">
                {selectedProject.dir_path && (
                  <button
                    className="btn"
                    onClick={() =>
                      host.openPlugin("files", { dirPath: selectedProject.dir_path }, "right")
                    }
                  >
                    <FolderOpen size={14} />
                    <span>Browse Folder</span>
                  </button>
                )}
                {(selectedProject.spec_file || selectedProject.dir_path) && (
                  <button
                    className="btn"
                    onClick={() =>
                      host.openFile(
                        selectedProject.spec_file?.endsWith(".yaml")
                          ? selectedProject.spec_file
                          : `${selectedProject.dir_path}/project.yaml`,
                        "files"
                      )
                    }
                  >
                    <FileCode2 size={14} />
                    <span>Edit project.yaml</span>
                  </button>
                )}
              </div>
            </div>

            {selectedProject.details?.summary && (
              <div className="project-section">
                <h3>Summary</h3>
                <p style={{ margin: 0, color: "var(--text-primary)" }}>{selectedProject.details.summary}</p>
                {((selectedProject.details?.machine_refs || []).length > 0 ||
                  (selectedProject.details?.accessory_refs || []).length > 0) && (
                  <div className="ws-card-tags" style={{ marginTop: 10 }}>
                    {(selectedProject.details?.machine_refs || []).map((ref: string) => (
                      <button
                        key={ref}
                        className="btn"
                        style={{ padding: "3px 8px", fontSize: 12 }}
                        onClick={() => openItemById(ref)}
                      >
                        <Cpu size={12} /> {ref}
                      </button>
                    ))}
                    {(selectedProject.details?.accessory_refs || []).map((ref: string) => (
                      <button
                        key={ref}
                        className="btn"
                        style={{ padding: "3px 8px", fontSize: 12 }}
                        onClick={() => openItemById(ref)}
                      >
                        <Package size={12} /> {ref}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Project Files */}
            <div className="project-section">
              <h3>
                <span>Project Files ({(selectedProject.files || []).length})</span>
              </h3>
              {(selectedProject.files || []).length === 0 ? (
                <div className="ws-card-sub">No files in this project folder yet.</div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  {(selectedProject.files || []).map((f: any) => {
                    const isCad =
                      [".sc", ".step", ".stp", ".igs", ".iges", ".stl", ".glb", ".gltf", ".3mf", ".obj"].includes(f.ext) ||
                      f.name.toLowerCase().endsWith(".sc.json");
                    return (
                      <div key={f.path} className="file-row" onClick={() => host.openFile(f.path)}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          {isCad ? <Box size={15} color="var(--accent)" /> : <FileCode2 size={15} color="var(--text-muted)" />}
                          <span className="mono" style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {f.rel_path}
                          </span>
                        </div>
                        <div className="plugin-toolbar-group">
                          <span className="ws-card-sub mono">{(f.size / 1024).toFixed(1)} KB</span>
                          {isCad ? (
                            <button
                              className="btn btn-primary"
                              style={{ padding: "3px 8px", fontSize: 11.5 }}
                              onClick={(e) => {
                                e.stopPropagation();
                                host.openFile(f.path, "solidcraft");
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
                                host.openFile(f.path, "files");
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

            {/* Interactive Tasks Checklist */}
            {selectedProject.tasks_path && (
              <div className="project-section">
                <h3>
                  <span>Tasks (tasks.md)</span>
                  <button
                    className="btn btn-ghost"
                    style={{ padding: "2px 8px", fontSize: 11.5 }}
                    onClick={() => host.openFile(selectedProject.tasks_path, "files")}
                  >
                    Edit Markdown
                  </button>
                </h3>
                {(() => {
                  const tasks = parseMarkdownTasks(selectedProject.tasks_md || "");
                  if (!tasks.length) {
                    return <pre className="ws-pre">{selectedProject.tasks_md || "(empty)"}</pre>;
                  }
                  return (
                    <div>
                      {tasks.map((t) => (
                        <label key={t.lineIndex} className={`task-item ${t.checked ? "done" : ""}`}>
                          <input
                            type="checkbox"
                            checked={t.checked}
                            onChange={() => toggleProjectTask(selectedProject, t)}
                          />
                          <span>{t.text}</span>
                        </label>
                      ))}
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        )}

        {/* MACHINES VIEW */}
        {data && section === "machines" && (
          <div className="card-grid">
            {data.machines
              .filter((m) => !q || JSON.stringify(m).toLowerCase().includes(q))
              .map((m) => {
                const ip = m.details?.network?.ip;
                const hasMoonraker = Boolean(
                  m.details?.network?.moonraker_api || m.details?.network?.live_query_script
                );
                return (
                  <article
                    key={m.id}
                    className="ws-card"
                    onClick={() => {
                      setDetailModal({
                        id: m.id,
                        title: m.name,
                        specFile: m.spec_file,
                        machineIdForLive: hasMoonraker ? m.id : undefined,
                        raw: m.details,
                      });
                      if (hasMoonraker) openMachineLive(m.id);
                      else setLiveTelemetry(null);
                    }}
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
                      {m.spec_file && <span className="badge mono">{m.spec_file}</span>}
                    </div>
                  </article>
                );
              })}
          </div>
        )}

        {/* ACCESSORIES VIEW */}
        {data && section === "accessories" && (
          <div className="card-grid">
            {data.accessories
              .filter((a) => {
                if (statusFilter !== "all" && a.status !== statusFilter) return false;
                if (domainFilter !== "all" && a.spec_file !== domainFilter) return false;
                if (q && !JSON.stringify(a).toLowerCase().includes(q)) return false;
                return true;
              })
              .map((a) => {
                const qty = a.stock?.quantity ? `${a.stock.quantity} ${a.stock.unit || ""}`.trim() : "";
                return (
                  <article
                    key={a.id}
                    className="ws-card"
                    onClick={() => {
                      setDetailModal({
                        id: a.id,
                        title: a.name,
                        specFile: a.spec_file,
                        url: a.source?.url,
                        notes: a.notes,
                        raw: a.raw,
                      });
                      setLiveTelemetry(null);
                    }}
                  >
                    <div className="ws-card-head">
                      <span className="badge badge-id">{a.id}</span>
                      <span className={`badge ${statusClass(a.status)}`}>{a.status}</span>
                    </div>
                    <h3 className="ws-card-title">{a.name}</h3>
                    <div className="ws-card-sub">
                      {a.category} · {a.domain}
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
        )}

        {/* FURNITURE VIEW */}
        {data && section === "furniture" && (
          <div className="card-grid">
            {(data.furniture || [])
              .filter((f) => !q || JSON.stringify(f).toLowerCase().includes(q))
              .map((f) => {
                const dims = f.details?.dimensions_mm;
                const dimStr =
                  dims && dims.width && dims.depth
                    ? `${dims.width} × ${dims.depth}${dims.height ? ` × ${dims.height}` : ""} mm`
                    : "";
                return (
                  <article
                    key={f.id}
                    className="ws-card"
                    onClick={() => {
                      setDetailModal({
                        id: f.id,
                        title: f.name,
                        specFile: f.spec_file,
                        notes: f.details?.notes,
                        raw: f.details,
                      });
                      setLiveTelemetry(null);
                    }}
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
        )}

        {/* ROOMS VIEW */}
        {data && section === "rooms" && (
          <div className="card-grid">
            {(data.rooms || [])
              .filter((r) => !q || JSON.stringify(r).toLowerCase().includes(q))
              .map((r) => {
                const d = r.details?.dimensions_mm;
                const dimStr = d ? `${(d.length / 1000).toFixed(2)} × ${(d.width / 1000).toFixed(2)} m` : "";
                const areaStr = d ? `${((d.length * d.width) / 1e6).toFixed(1)} m²` : "";
                return (
                  <article
                    key={r.id}
                    className="ws-card"
                    onClick={() => {
                      setDetailModal({
                        id: r.id,
                        title: r.name,
                        specFile: r.spec_file,
                        raw: r.details,
                      });
                      setLiveTelemetry(null);
                    }}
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
                      {r.spec_file && <span className="badge mono">{r.spec_file}</span>}
                    </div>
                  </article>
                );
              })}
          </div>
        )}
      </div>

      {/* Item Detail Modal */}
      {detailModal && (
        <div className="ws-modal-backdrop" onClick={() => setDetailModal(null)}>
          <div className="ws-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ws-modal-head">
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <span className="badge badge-id">{detailModal.id}</span>
                  {detailModal.specFile && <span className="ws-card-sub mono">{detailModal.specFile}</span>}
                </div>
                <h2 style={{ margin: "6px 0 0", fontSize: 16 }}>{detailModal.title}</h2>
              </div>
              <div className="plugin-toolbar-group">
                {detailModal.specFile && (
                  <button
                    className="btn"
                    onClick={() => {
                      const f = detailModal.specFile!;
                      setDetailModal(null);
                      host.openFile(f, "files");
                    }}
                  >
                    <FileCode2 size={14} /> Edit YAML
                  </button>
                )}
                <button className="btn btn-ghost btn-icon" onClick={() => setDetailModal(null)}>
                  <X size={16} />
                </button>
              </div>
            </div>
            <div className="ws-modal-body">
              {detailModal.url && (
                <div>
                  <a href={detailModal.url} target="_blank" rel="noopener noreferrer">
                    Open Product Page <ExternalLink size={12} style={{ verticalAlign: "middle" }} />
                  </a>
                </div>
              )}
              {detailModal.notes && (
                <p style={{ margin: 0 }}>
                  <strong>Notes:</strong> {detailModal.notes}
                </p>
              )}
              {liveTelemetry && (
                <div className="project-section">
                  <h3>Live Moonraker Telemetry</h3>
                  {liveTelemetry.loading ? (
                    <div className="ws-card-sub">Querying printer...</div>
                  ) : liveTelemetry.online ? (
                    <pre className="ws-pre">{JSON.stringify(liveTelemetry.live, null, 2)}</pre>
                  ) : (
                    <div className="ws-card-sub">
                      Printer offline — showing <code>last_live_snapshot</code> from YAML below.
                    </div>
                  )}
                </div>
              )}
              <pre className="ws-pre">{JSON.stringify(detailModal.raw, null, 2)}</pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
