import React, { useCallback, useEffect, useRef, useState } from "react";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { oneDark } from "@codemirror/theme-one-dark";
import { yaml } from "@codemirror/lang-yaml";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { python } from "@codemirror/lang-python";
import { javascript } from "@codemirror/lang-javascript";
import {
  ArrowLeft,
  Box,
  ChevronDown,
  ChevronRight,
  Download,
  File as FileIcon,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  RefreshCw,
  Save,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { hostApi } from "../../sdk/hostApi";
import type { FsReadResult, FsTreeNode, GitStatusResult, PluginProps } from "../../sdk/types";

function languageForPath(path: string) {
  const lower = path.toLowerCase();
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return yaml();
  if (lower.endsWith(".md")) return markdown();
  if (lower.endsWith(".json") || lower.endsWith(".sc")) return json();
  if (lower.endsWith(".py")) return python();
  if (lower.endsWith(".js") || lower.endsWith(".ts") || lower.endsWith(".tsx") || lower.endsWith(".jsx")) {
    return javascript({ typescript: lower.endsWith(".ts") || lower.endsWith(".tsx"), jsx: lower.endsWith("x") });
  }
  return [];
}

function isCadPath(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.endsWith(".sc") ||
    lower.endsWith(".sc.json") ||
    lower.endsWith(".step") ||
    lower.endsWith(".stp") ||
    lower.endsWith(".stl") ||
    lower.endsWith(".glb")
  );
}

function isImagePath(path: string): boolean {
  const lower = path.toLowerCase();
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"].some((e) => lower.endsWith(e));
}

export const FilesPlugin: React.FC<PluginProps> = ({ host, panelId, params, isMobile }) => {
  const [tree, setTree] = useState<FsTreeNode | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["", "projects", "specs"]));
  const [selectedDir, setSelectedDir] = useState<string>("");
  const [activeFile, setActiveFile] = useState<FsReadResult | null>(null);
  const [draftContent, setDraftContent] = useState<string>("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatusResult | null>(null);
  const [gitModal, setGitModal] = useState<{ diff: string } | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [mobileShowEditor, setMobileShowEditor] = useState(false);

  const editorHostRef = useRef<HTMLDivElement | null>(null);
  const editorViewRef = useRef<EditorView | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const activeFileRef = useRef<FsReadResult | null>(null);
  const draftRef = useRef<string>("");
  const dirtyRef = useRef<boolean>(false);

  activeFileRef.current = activeFile;
  draftRef.current = draftContent;
  dirtyRef.current = dirty;

  const refreshTree = useCallback(async () => {
    try {
      const [t, gs] = await Promise.all([hostApi.fs.tree("", 6), hostApi.fs.gitStatus()]);
      setTree(t);
      setGitStatus(gs);
    } catch (err: any) {
      host.notify(`File tree error: ${err.message}`, "error");
    }
  }, [host]);

  useEffect(() => {
    refreshTree();
  }, [refreshTree]);

  const loadFile = useCallback(
    async (path: string) => {
      try {
        const res = await hostApi.fs.read(path);
        setActiveFile(res);
        setDraftContent(res.content ?? "");
        setDirty(false);
        const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
        setSelectedDir(parent);
        if (parent) {
          setExpanded((prev) => {
            const next = new Set(prev);
            const parts = parent.split("/");
            let acc = "";
            for (const part of parts) {
              acc = acc ? `${acc}/${part}` : part;
              next.add(acc);
            }
            return next;
          });
        }
        host.setContextMeta(panelId, {
          title: `Files · ${res.name}`,
          filePath: res.path,
          summary: res.path,
        });
        if (isMobile) setMobileShowEditor(true);
      } catch (err: any) {
        host.notify(`Failed to open '${path}': ${err.message}`, "error");
      }
    },
    [host, panelId, isMobile]
  );

  const saveActiveFile = useCallback(
    async (force = false) => {
      const f = activeFileRef.current;
      if (!f || f.binary) return { ok: false, error: "No editable file open" };
      setSaving(true);
      try {
        const res = await hostApi.fs.write(f.path, draftRef.current, force ? undefined : f.etag);
        setActiveFile((prev) => (prev ? { ...prev, etag: res.etag, mtime: res.mtime, size: res.size, content: draftRef.current } : prev));
        setDirty(false);
        host.notify(`Saved ${f.path}`, "success");
        refreshTree();
        return { ok: true, path: f.path, etag: res.etag };
      } catch (err: any) {
        if (String(err.message).includes("etag") && !force) {
          if (window.confirm(`'${f.path}' was changed on disk. Overwrite anyway?`)) {
            return await saveActiveFile(true);
          }
        } else {
          host.notify(`Save failed: ${err.message}`, "error");
        }
        return { ok: false, error: err.message };
      } finally {
        setSaving(false);
      }
    },
    [host, refreshTree]
  );

  // Open initial file/dir from params
  useEffect(() => {
    if (params?.filePath) {
      loadFile(String(params.filePath));
    } else if (params?.dirPath) {
      const dir = String(params.dirPath);
      setSelectedDir(dir);
      setExpanded((prev) => {
        const next = new Set(prev);
        const parts = dir.split("/");
        let acc = "";
        for (const p of parts) {
          acc = acc ? `${acc}/${p}` : p;
          next.add(acc);
        }
        return next;
      });
    }
  }, [params?.filePath, params?.dirPath, loadFile]);

  // Mount/recreate CodeMirror when active text file changes
  useEffect(() => {
    const container = editorHostRef.current;
    if (!container || !activeFile || activeFile.binary) {
      editorViewRef.current?.destroy();
      editorViewRef.current = null;
      return;
    }

    editorViewRef.current?.destroy();
    const state = EditorState.create({
      doc: activeFile.content ?? "",
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          {
            key: "Mod-s",
            run: () => {
              saveActiveFile();
              return true;
            },
          },
        ]),
        oneDark,
        languageForPath(activeFile.path),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const text = update.state.doc.toString();
            setDraftContent(text);
            setDirty(text !== (activeFileRef.current?.content ?? ""));
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent: container });
    editorViewRef.current = view;
    return () => {
      view.destroy();
      editorViewRef.current = null;
    };
  }, [activeFile?.path, activeFile?.etag, activeFile?.binary, saveActiveFile]);

  // Subscribe to external filesystem changes
  useEffect(() => {
    return host.subscribeFsChange((ev) => {
      refreshTree();
      if (activeFileRef.current && ev.path === activeFileRef.current.path && !dirtyRef.current) {
        loadFile(ev.path);
      }
    });
  }, [host, refreshTree, loadFile]);

  // Register AI agent actions
  useEffect(() => {
    return host.registerActionHandler("files", async (action, actionParams) => {
      switch (action) {
        case "open_file": {
          const path = String(actionParams.path || "");
          if (!path) throw new Error("path is required");
          await loadFile(path);
          return { ok: true, path };
        }
        case "save_file":
          return await saveActiveFile(Boolean(actionParams.force));
        case "reload_file":
          if (!activeFileRef.current) throw new Error("No file open");
          await loadFile(activeFileRef.current.path);
          return { ok: true, path: activeFileRef.current.path };
        case "reveal_dir": {
          const dir = String(actionParams.path || "");
          setSelectedDir(dir);
          setExpanded((prev) => new Set(prev).add(dir));
          return { ok: true, dir };
        }
        case "refresh_tree":
          await refreshTree();
          return { ok: true };
        default:
          throw new Error(`Unknown files action: ${action}`);
      }
    });
  }, [host, loadFile, saveActiveFile, refreshTree]);

  const handleCreateFile = async () => {
    const base = selectedDir ? `${selectedDir}/` : "";
    const rel = window.prompt("New file path (relative to workshop-data):", `${base}notes.md`);
    if (!rel) return;
    try {
      await hostApi.fs.write(rel, "");
      await refreshTree();
      await loadFile(rel);
      host.notify(`Created ${rel}`, "success");
    } catch (err: any) {
      host.notify(`Create failed: ${err.message}`, "error");
    }
  };

  const handleCreateFolder = async () => {
    const base = selectedDir ? `${selectedDir}/` : "";
    const rel = window.prompt("New folder path:", `${base}new-folder`);
    if (!rel) return;
    try {
      await hostApi.fs.mkdir(rel);
      await refreshTree();
      host.notify(`Created folder ${rel}`, "success");
    } catch (err: any) {
      host.notify(`Folder failed: ${err.message}`, "error");
    }
  };

  const handleDeleteActive = async () => {
    if (!activeFile) return;
    if (!window.confirm(`Delete '${activeFile.path}' from workshop-data?`)) return;
    try {
      await hostApi.fs.remove(activeFile.path);
      host.notify(`Deleted ${activeFile.path}`, "warning");
      setActiveFile(null);
      setDirty(false);
      await refreshTree();
    } catch (err: any) {
      host.notify(`Delete failed: ${err.message}`, "error");
    }
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const res = await hostApi.fs.upload(selectedDir, file);
      host.notify(`Uploaded ${res.path}`, "success");
      await refreshTree();
    } catch (err: any) {
      host.notify(`Upload failed: ${err.message}`, "error");
    }
  };

  const openGitModal = async () => {
    try {
      const d = await hostApi.fs.gitDiff();
      setGitModal({ diff: d.diff || "(No unstaged diff; check untracked files below)" });
    } catch (err: any) {
      host.notify(`Git diff failed: ${err.message}`, "error");
    }
  };

  const handleGitCommit = async () => {
    if (!commitMsg.trim()) return;
    try {
      await hostApi.fs.gitCommit(commitMsg.trim());
      host.notify("Committed changes to workshop-data", "success");
      setCommitMsg("");
      setGitModal(null);
      await refreshTree();
    } catch (err: any) {
      host.notify(`Commit failed: ${err.message}`, "error");
    }
  };

  const renderNode = (node: FsTreeNode, depth = 0): React.ReactNode => {
    if (node.type === "dir") {
      const isOpen = expanded.has(node.path);
      const isSel = selectedDir === node.path;
      return (
        <div key={node.path || "__root"}>
          {node.path !== "" && (
            <div
              className={`tree-row ${isSel ? "selected" : ""}`}
              style={{ paddingLeft: 8 + depth * 14 }}
              onClick={() => {
                setSelectedDir(node.path);
                setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(node.path)) next.delete(node.path);
                  else next.add(node.path);
                  return next;
                });
              }}
            >
              {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              {isOpen ? <FolderOpen size={14} color="var(--accent)" /> : <Folder size={14} />}
              <span className="tree-row-label">{node.name}</span>
            </div>
          )}
          {(node.path === "" || isOpen) &&
            (node.children || []).map((child) => renderNode(child, node.path === "" ? 0 : depth + 1))}
        </div>
      );
    }

    const isSel = activeFile?.path === node.path;
    const cad = isCadPath(node.path);
    return (
      <div
        key={node.path}
        className={`tree-row ${isSel ? "selected" : ""}`}
        style={{ paddingLeft: 22 + depth * 14 }}
        onClick={() => loadFile(node.path)}
      >
        {cad ? <Box size={14} color="var(--accent)" /> : <FileIcon size={13} />}
        <span className="tree-row-label mono" style={{ fontSize: 12 }}>
          {node.name}
        </span>
      </div>
    );
  };

  const showTree = !isMobile || !mobileShowEditor;
  const showEditor = !isMobile || mobileShowEditor;

  return (
    <div className="plugin-root">
      <div className="plugin-toolbar">
        <div className="plugin-toolbar-group">
          {isMobile && mobileShowEditor && (
            <button className="btn" onClick={() => setMobileShowEditor(false)}>
              <ArrowLeft size={14} /> Tree
            </button>
          )}
          <button className="btn" title="New file" onClick={handleCreateFile}>
            <FilePlus2 size={14} /> {!isMobile && "File"}
          </button>
          <button className="btn" title="New folder" onClick={handleCreateFolder}>
            <FolderPlus size={14} /> {!isMobile && "Folder"}
          </button>
          <button className="btn" title="Upload file into selected directory" onClick={() => uploadInputRef.current?.click()}>
            <Upload size={14} /> {!isMobile && "Upload"}
          </button>
          <input ref={uploadInputRef} type="file" style={{ display: "none" }} onChange={handleUpload} />
          <button className="btn btn-ghost btn-icon" title="Refresh" onClick={refreshTree}>
            <RefreshCw size={14} />
          </button>
        </div>

        <div className="plugin-toolbar-group">
          {gitStatus?.is_git && (
            <button
              className={`btn ${gitStatus.clean ? "" : "badge-warn"}`}
              onClick={openGitModal}
              title="Inspect Git status and commit changes in workshop-data"
            >
              <GitBranch size={13} />
              <span>{gitStatus.branch || "git"}</span>
              {!gitStatus.clean && <span className="mono">({gitStatus.changes.length})</span>}
            </button>
          )}
          {activeFile && !activeFile.binary && (
            <button
              id="btn-save-file"
              className={`btn ${dirty ? "btn-primary" : ""}`}
              disabled={saving || !dirty}
              onClick={() => saveActiveFile()}
            >
              <Save size={14} />
              <span>{saving ? "Saving..." : dirty ? "Save" : "Saved"}</span>
            </button>
          )}
          {activeFile && isCadPath(activeFile.path) && (
            <button className="btn btn-primary" onClick={() => host.openFile(activeFile.path, "solidcraft")}>
              <Box size={14} /> Open in 3D
            </button>
          )}
          {activeFile && (
            <button className="btn btn-danger btn-icon" title="Delete file" onClick={handleDeleteActive}>
              <Trash2 size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="files-layout">
        {showTree && (
          <div className="files-tree-pane">
            <div style={{ padding: "7px 10px", fontSize: 11.5, color: "var(--text-muted)", borderBottom: "1px solid var(--border-subtle)" }}>
              TARGET DIR: <code style={{ color: "var(--text-secondary)" }}>/{selectedDir}</code>
            </div>
            <div className="files-tree-scroll">{tree ? renderNode(tree) : <div className="empty-state">Loading files...</div>}</div>
          </div>
        )}

        {showEditor && (
          <div className="files-editor-pane">
            {!activeFile ? (
              <div className="empty-state">
                <Folder size={28} />
                <div>Select any file from <code>workshop-data/</code> to view or edit.</div>
              </div>
            ) : (
              <>
                <div
                  style={{
                    padding: "6px 12px",
                    borderBottom: "1px solid var(--border-subtle)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    background: "var(--bg-elevated)",
                    fontSize: 12,
                  }}
                >
                  <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {activeFile.path}
                    {dirty && <span style={{ color: "var(--amber)", marginLeft: 8 }}>● modified</span>}
                  </span>
                  <div className="plugin-toolbar-group">
                    <span className="ws-card-sub mono">{(activeFile.size / 1024).toFixed(1)} KB</span>
                    <a className="btn btn-ghost btn-icon" href={hostApi.fs.rawUrl(activeFile.path)} download={activeFile.name} title="Download">
                      <Download size={13} />
                    </a>
                  </div>
                </div>

                {activeFile.binary ? (
                  <div className="empty-state">
                    {isImagePath(activeFile.path) ? (
                      <img
                        src={hostApi.fs.rawUrl(activeFile.path)}
                        alt={activeFile.name}
                        style={{ maxWidth: "100%", maxHeight: "65vh", borderRadius: 10, border: "1px solid var(--border-subtle)" }}
                      />
                    ) : (
                      <>
                        <FileIcon size={32} />
                        <strong>{activeFile.name}</strong>
                        <span className="ws-card-sub">
                          Binary file ({activeFile.mime}, {(activeFile.size / 1024).toFixed(1)} KB)
                        </span>
                        <div className="plugin-toolbar-group">
                          {isCadPath(activeFile.path) && (
                            <button className="btn btn-primary" onClick={() => host.openFile(activeFile.path, "solidcraft")}>
                              <Box size={14} /> Open in SolidCraft 3D
                            </button>
                          )}
                          <a className="btn" href={hostApi.fs.rawUrl(activeFile.path)} download={activeFile.name}>
                            <Download size={14} /> Download
                          </a>
                        </div>
                      </>
                    )}
                  </div>
                ) : (
                  <div ref={editorHostRef} className="cm-container" />
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Git Status & Commit Modal */}
      {gitModal && (
        <div className="ws-modal-backdrop" onClick={() => setGitModal(null)}>
          <div className="ws-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ws-modal-head">
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <GitBranch size={16} />
                <h2 style={{ margin: 0, fontSize: 15 }}>workshop-data Git ({gitStatus?.branch})</h2>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={() => setGitModal(null)}>
                <X size={16} />
              </button>
            </div>
            <div className="ws-modal-body">
              <div>
                <strong style={{ display: "block", marginBottom: 6 }}>
                  Changed Files ({gitStatus?.changes.length || 0})
                </strong>
                {gitStatus?.changes.length ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {gitStatus.changes.map((c) => (
                      <div key={c.path} className="mono" style={{ fontSize: 12 }}>
                        <span className="badge badge-warn" style={{ marginRight: 8 }}>
                          {c.status}
                        </span>
                        {c.path}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="ws-card-sub">Working tree is clean.</div>
                )}
              </div>

              {gitStatus && !gitStatus.clean && (
                <div style={{ display: "flex", gap: 8 }}>
                  <input
                    className="input"
                    style={{ flex: 1 }}
                    placeholder="Commit message (e.g. update project specs)"
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") handleGitCommit();
                    }}
                  />
                  <button className="btn btn-primary" disabled={!commitMsg.trim()} onClick={handleGitCommit}>
                    Commit Locally
                  </button>
                </div>
              )}

              <pre className="ws-pre" style={{ maxHeight: 300 }}>
                {gitModal.diff}
              </pre>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
