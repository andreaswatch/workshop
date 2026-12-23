export interface AgentActionDef {
  name: string;
  description: string;
}

export interface PluginManifest {
  id: string;
  name: string;
  shortName?: string;
  description?: string;
  icon?: string;
  kind: "builtin" | "iframe" | "mcp-app";
  entry?: string;
  singleton?: boolean;
  coopIsolated?: boolean;
  order?: number;
  fileExtensions?: string[];
  permissions?: string[];
  agentActions?: AgentActionDef[];
  source?: string;
}

export interface FsTreeNode {
  name: string;
  path: string;
  /** Filesystem root this node belongs to: workshop-data ("data") or the Workshop OS repo ("os", paths prefixed with @os/). */
  root?: "data" | "os";
  type: "file" | "dir";
  ext?: string;
  size?: number;
  mtime?: number;
  children?: FsTreeNode[];
}

export interface FsReadResult {
  path: string;
  root?: "data" | "os";
  name: string;
  binary: boolean;
  content: string | null;
  size: number;
  mtime: number;
  etag: string;
  mime: string;
}

export interface GitStatusResult {
  is_git: boolean;
  branch?: string | null;
  clean: boolean;
  changes: Array<{ status: string; path: string }>;
  error?: string;
}

export interface InventoryPayload {
  schema_version: string;
  updated_at?: string;
  counts: {
    machines: number;
    accessories: number;
    furniture: number;
    rooms: number;
    projects: number;
  };
  machines: Array<Record<string, any>>;
  accessories: Array<Record<string, any>>;
  furniture: Array<Record<string, any>>;
  rooms: Array<Record<string, any>>;
  projects: Array<Record<string, any>>;
}

export interface CadFilesPayload {
  solidcraft_web_available: boolean;
  solidcraft_version: string | null;
  solidcraft_tag: string | null;
  files: Array<{
    name: string;
    ext: string;
    path: string;
    size_kb: number;
  }>;
}

export interface AppConfig {
  version: string;
  agents_url: string;
  opencode_url: string;
  openwebui_url?: string;
  data_dir_name: string;
  /** Public MCP endpoint path for external agents (default "/mcp"). */
  mcp_path?: string;
  /** False when the data dir is the repo root itself (OS tree would duplicate the data tree). */
  os_available?: boolean;
  os_root_name?: string;
  solidcraft: {
    available: boolean;
    version: string | null;
    tag: string | null;
  };
}

export type ToastLevel = "info" | "success" | "warning" | "error";

export type PluginActionHandler = (action: string, params: Record<string, any>) => Promise<any> | any;

export interface HostBridge {
  openPlugin: (pluginId: string, params?: Record<string, any>, position?: string) => void;
  openFile: (path: string, pluginId?: string) => void;
  closePanel: (panelId: string) => void;
  notify: (message: string, level?: ToastLevel) => void;
  setContextMeta: (panelId: string, meta: { title?: string; filePath?: string; summary?: string }) => void;
  registerActionHandler: (pluginId: string, handler: PluginActionHandler) => () => void;
  subscribeFsChange: (cb: (event: { event: string; path: string }) => void) => () => void;
}

export interface PluginProps {
  host: HostBridge;
  panelId: string;
  plugin: PluginManifest;
  params: Record<string, any>;
  isMobile: boolean;
}
