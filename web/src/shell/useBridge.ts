import { useEffect, useRef, useState } from "react";

export type BridgeStatus = "connecting" | "online" | "offline";

export interface BridgeStatePayload {
  device: "desktop" | "mobile";
  activePanelId: string | null;
  activePluginId: string | null;
  activeFile: string | null;
  activeSummary: string | null;
  aiSidebarOpen: boolean;
  opencodeSidebarOpen?: boolean;
  sidebars?: {
    left: string[];
    right: string[];
    activeLeft: string | null;
    activeRight: string | null;
    leftOpen: boolean;
    rightOpen: boolean;
  };
  openPanels: Array<{
    panelId: string;
    pluginId: string;
    title: string;
    filePath?: string;
  }>;
  plugins: Array<{
    id: string;
    name: string;
    kind: string;
    fileExtensions: string[];
    agentActions: Array<{ name: string; description: string }>;
  }>;
}

export type RpcExecutor = (method: string, params: Record<string, any>) => Promise<any>;

const CLIENT_ID_KEY = "workshop_os_client_id";
export const SESSION_NAME_KEY = "workshop_os_session_name";

function randomId(device: string): string {
  return `${device}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Persistent per-device client id (localStorage survives browser restarts). */
function getStableClientId(device: string): string {
  try {
    let existing = localStorage.getItem(CLIENT_ID_KEY);
    if (!existing) {
      existing = randomId(device);
      localStorage.setItem(CLIENT_ID_KEY, existing);
    }
    return existing;
  } catch {
    return randomId(device);
  }
}

export function loadSessionName(): string {
  try {
    return localStorage.getItem(SESSION_NAME_KEY) || "";
  } catch {
    return "";
  }
}

export function saveSessionName(name: string): void {
  try {
    if (name) localStorage.setItem(SESSION_NAME_KEY, name);
    else localStorage.removeItem(SESSION_NAME_KEY);
  } catch {
    // ignore storage errors
  }
}

export function useBridge(
  device: "desktop" | "mobile",
  statePayload: BridgeStatePayload,
  rpcExecutor: RpcExecutor,
  onFsChanged: (event: { event: string; path: string }) => void,
  sessionName: string = ""
) {
  const [status, setStatus] = useState<BridgeStatus>("connecting");
  const [clientId, setClientId] = useState<string>(() => getStableClientId(device));
  const wsRef = useRef<WebSocket | null>(null);
  const stateRef = useRef(statePayload);
  const rpcRef = useRef(rpcExecutor);
  const fsRef = useRef(onFsChanged);

  stateRef.current = statePayload;
  rpcRef.current = rpcExecutor;
  fsRef.current = onFsChanged;

  useEffect(() => {
    let closed = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempt = 0;

    const cid = getStableClientId(device);
    setClientId(cid);

    const connect = () => {
      if (closed) return;
      setStatus("connecting");
      const proto = location.protocol === "https:" ? "wss:" : "ws:";
      const nameParam = sessionName ? `&name=${encodeURIComponent(sessionName)}` : "";
      const url = `${proto}//${location.host}/api/ws?client_id=${encodeURIComponent(cid)}&device=${encodeURIComponent(device)}${nameParam}`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch {
        setStatus("offline");
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (closed) return;
        attempt = 0;
        setStatus("online");
        ws.send(JSON.stringify({ type: "state_update", state: stateRef.current }));
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping" }));
          }
        }, 25000);
      };

      ws.onmessage = async (evt) => {
        let msg: any;
        try {
          msg = JSON.parse(evt.data);
        } catch {
          return;
        }
        if (msg.type === "hello" && msg.client_id) {
          setClientId(msg.client_id);
          return;
        }
        if (msg.type === "fs_changed" && msg.payload) {
          fsRef.current(msg.payload);
          return;
        }
        if (msg.type === "rpc_request" && msg.id && msg.method) {
          try {
            const result = await rpcRef.current(msg.method, msg.params || {});
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "rpc_response", id: msg.id, ok: true, result }));
            }
          } catch (err: any) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "rpc_response",
                  id: msg.id,
                  ok: false,
                  error: err?.message || String(err),
                })
              );
            }
          }
        }
      };

      ws.onclose = () => {
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (closed) return;
        setStatus("offline");
        const delay = Math.min(10000, 800 * Math.pow(1.6, attempt++));
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      wsRef.current?.close();
    };
  }, [device, sessionName]);

  // Push state updates whenever UI state changes
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "state_update", state: statePayload }));
    }
  }, [statePayload]);

  return { status, clientId };
}
