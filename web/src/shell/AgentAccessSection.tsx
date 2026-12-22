import React, { useCallback, useEffect, useState } from "react";
import { KeyRound, MonitorSmartphone, RefreshCw, Trash2 } from "lucide-react";
import { hostApi, type AgentToken, type BrowserSession } from "../sdk/hostApi";

interface AgentAccessSectionProps {
  mcpPath: string;
  clientId: string;
  sessionName: string;
  onRenameSession: (name: string) => void;
}

function formatTime(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "never";
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export const AgentAccessSection: React.FC<AgentAccessSectionProps> = ({
  mcpPath,
  clientId,
  sessionName,
  onRenameSession,
}) => {
  const [tokens, setTokens] = useState<AgentToken[]>([]);
  const [sessions, setSessions] = useState<BrowserSession[]>([]);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState(sessionName);
  const [tokenName, setTokenName] = useState("");
  const [defaultSession, setDefaultSession] = useState("");
  const [allowControl, setAllowControl] = useState(true);
  const [allowFiles, setAllowFiles] = useState(true);
  const [allowShell, setAllowShell] = useState(false);
  const [freshToken, setFreshToken] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => setNameDraft(sessionName), [sessionName]);

  const refresh = useCallback(() => {
    hostApi.tokens
      .list()
      .then((res) => setTokens(res.tokens))
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    hostApi
      .sessions()
      .then((res) => {
        setSessions(res.sessions);
        setSessionsError(null);
      })
      .catch((err) => {
        setSessions([]);
        setSessionsError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const mcpUrl = `${typeof location !== "undefined" ? location.origin : ""}${mcpPath || "/mcp"}`;

  const createToken = async () => {
    const name = tokenName.trim();
    if (!name) {
      setError("Give the token a name (e.g. the agent or model it is for).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await hostApi.tokens.create(
        name,
        [
          "read",
          ...(allowControl ? ["control"] : []),
          ...(allowFiles ? ["files"] : []),
          ...(allowShell ? ["shell"] : []),
        ],
        defaultSession.trim()
      );
      setFreshToken(res.token);
      setTokenName("");
      refresh();
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const revokeToken = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      await hostApi.tokens.revoke(id);
      refresh();
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleScope = async (token: AgentToken, scope: "control" | "files" | "shell") => {
    const has = token.scopes.includes(scope);
    const next = [
      "read",
      ...(["control", "files", "shell"] as const).filter((s) =>
        s === scope ? !has : token.scopes.includes(s)
      ),
    ];
    setBusy(true);
    setError(null);
    try {
      await hostApi.tokens.updateScopes(token.id, next);
      refresh();
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyText = (label: string, text: string) => {
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(label);
        window.setTimeout(() => setCopied(null), 2000);
      },
      () => setError("Clipboard not available in this browser context.")
    );
  };

  const freshTokenUrl = freshToken ? `${location.origin}${mcpPath || "/mcp"}/${freshToken}` : "";

  return (
    <div className="ws-card" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <KeyRound size={20} color="var(--accent)" />
        <h3 style={{ margin: 0 }}>External Agents &amp; MCP Access</h3>
        <span className="badge badge-id">/mcp</span>
      </div>

      <div>
        <strong style={{ display: "block", marginBottom: 6 }}>This device session</strong>
        <p className="ws-card-sub" style={{ marginTop: 0 }}>
          The name identifies this browser/device in the MCP tools (<code>ui_list_sessions</code>,{" "}
          <code>session</code> argument). It persists on this device. Client id: <code>{clientId}</code>
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input
            className="input"
            style={{ flex: "1 1 220px" }}
            placeholder="e.g. workshop-desktop, tablet, office-laptop"
            value={nameDraft}
            onChange={(e) => setNameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onRenameSession(nameDraft.trim());
            }}
          />
          <button className="btn btn-primary" disabled={nameDraft.trim() === sessionName} onClick={() => onRenameSession(nameDraft.trim())}>
            Save name
          </button>
        </div>
      </div>

      <div>
        <strong style={{ display: "block", marginBottom: 6 }}>MCP endpoint</strong>
        <p className="ws-card-sub" style={{ marginTop: 0 }}>
          Streamable HTTP (JSON-RPC). Every external agent authenticates with its own bearer token.
        </p>
        <pre className="ws-pre">{`URL:    ${mcpUrl}
Header: Authorization: Bearer <agent token>`}</pre>
      </div>

      <div>
        <strong style={{ display: "block", marginBottom: 6 }}>Agent tokens</strong>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <input
            className="input"
            style={{ flex: "1 1 220px" }}
            placeholder="Token name, e.g. chatgpt, gemini, claude, copilot"
            value={tokenName}
            onChange={(e) => setTokenName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") createToken();
            }}
          />
          <input
            className="input"
            style={{ flex: "1 1 220px" }}
            placeholder="Default session name (optional, e.g. workshop-desktop)"
            value={defaultSession}
            onChange={(e) => setDefaultSession(e.target.value)}
            title="Tools without an explicit session argument target this named browser session"
          />
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }} title="Drive the live UI: open plugins/files, plugin actions, SolidCraft">
            <input type="checkbox" checked={allowControl} onChange={(e) => setAllowControl(e.target.checked)} />
            control (drive UI)
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }} title="Read/write workshop-data and the Workshop OS repo via fs_* and git_* MCP tools">
            <input type="checkbox" checked={allowFiles} onChange={(e) => setAllowFiles(e.target.checked)} />
            files (read/write)
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }} title="Run shell commands on the host via the run_command MCP tool (full local-agent parity)">
            <input type="checkbox" checked={allowShell} onChange={(e) => setAllowShell(e.target.checked)} />
            shell (run commands)
          </label>
          <button className="btn btn-primary" disabled={busy} onClick={createToken}>
            Create token
          </button>
          <button className="btn" disabled={busy} onClick={refresh} title="Reload tokens and sessions">
            <RefreshCw size={14} />
          </button>
        </div>
        <p className="ws-card-sub">
          Every token includes <code>read</code> (sessions, state, plugins, inventory). <code>control</code> drives the
          live UI, <code>files</code> reads/writes workshop-data and the Workshop OS repo (incl. Git), <code>shell</code>{" "}
          runs commands on the host &mdash; treat <code>shell</code> tokens like an operator login. The default session
          is used when an agent does not name a session explicitly.
        </p>
        {error && <p style={{ color: "var(--red)", margin: "6px 0" }}>{error}</p>}
        {freshToken && (
          <div style={{ margin: "8px 0" }}>
            <p className="ws-card-sub" style={{ marginTop: 0 }}>
              New token (shown only once &mdash; copy it into the agent now):
            </p>
            <pre className="ws-pre" onClick={() => copyText("token", freshToken)} style={{ cursor: "pointer" }} title="Click to copy the token">
              {freshToken}
            </pre>
            <pre className="ws-pre" onClick={() => copyText("url", freshTokenUrl)} style={{ cursor: "pointer" }} title="Click to copy the MCP URL">
              {freshTokenUrl}
            </pre>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button className="btn btn-primary" onClick={() => copyText("url", freshTokenUrl)}>
                Copy MCP URL
              </button>
              <button className="btn" onClick={() => copyText("token", freshToken)}>
                Copy token
              </button>
              <button className="btn" onClick={() => setFreshToken(null)}>
                Done
              </button>
              {copied && (
                <span className="ws-card-sub" style={{ color: "var(--green, #4ade80)" }}>
                  Copied {copied === "url" ? "MCP URL" : "token"} to clipboard
                </span>
              )}
            </div>
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
          {tokens.length === 0 && <div className="ws-card-sub">No tokens yet.</div>}
          {tokens.map((t) => (
            <div
              key={t.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
                padding: "8px 12px",
                borderRadius: 10,
                background: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)",
                opacity: t.revoked ? 0.55 : 1,
              }}
            >
              <div>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <strong>{t.name}</strong>
                  <span className="badge mono">{t.prefix}…</span>
                  {t.default_session && (
                    <span className="badge" title="Default session for tools without an explicit session">
                      → {t.default_session}
                    </span>
                  )}
                  <span className="badge badge-info" title="Always included: sessions, state, plugins, inventory">
                    read
                  </span>
                  {(["control", "files", "shell"] as const).map((s) => {
                    const granted = t.scopes.includes(s);
                    const disabled = t.revoked || busy;
                    const titles: Record<string, string> = {
                      control: "Drive the live UI (plugins, files, SolidCraft)",
                      files: "Read/write workshop-data and the Workshop OS repo incl. Git",
                      shell: "Run shell commands on the host (full local-agent parity)",
                    };
                    const labels: Record<string, string> = {
                      control: "control",
                      files: "files",
                      shell: "shell",
                    };
                    return (
                      <button
                        key={s}
                        className={`badge ${s === "shell" ? "badge-err" : "badge-warn"}`}
                        disabled={disabled}
                        title={
                          granted
                            ? `${titles[s]} - granted. Click to remove this scope from the token.`
                            : `${titles[s]} - NOT granted. Click to grant it to this token.`
                        }
                        onClick={() => toggleScope(t, s)}
                        style={{
                          cursor: disabled ? "default" : "pointer",
                          opacity: granted ? 1 : 0.38,
                          borderStyle: granted ? "solid" : "dashed",
                          padding: "2px 8px",
                          fontSize: "0.8rem",
                          font: "inherit",
                        }}
                      >
                        {granted ? labels[s] : `+ ${labels[s]}`}
                      </button>
                    );
                  })}
                  {t.revoked ? (
                    <span className="badge badge-err">revoked</span>
                  ) : (
                    <span className="badge badge-ok">active</span>
                  )}
                </div>
                <div className="ws-card-sub" style={{ marginTop: 4 }}>
                  Created {formatTime(t.created_at)} · Last used {formatTime(t.last_used_at)}
                  {!t.revoked && " · click a scope badge to grant or remove it"}
                </div>
              </div>
              {!t.revoked && (
                <button className="btn btn-danger" disabled={busy} onClick={() => revokeToken(t.id)} title="Revoke token">
                  <Trash2 size={14} /> Revoke
                </button>
              )}
            </div>
          ))}
        </div>
      </div>

      <div>
        <strong style={{ display: "block", marginBottom: 6 }}>Connected sessions</strong>
        {sessionsError && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "8px 12px",
              borderRadius: 10,
              marginBottom: 8,
              background: "var(--amber-soft)",
              border: "1px solid var(--amber)",
              color: "var(--text-secondary)",
              fontSize: 12,
            }}
          >
            <MonitorSmartphone size={14} color="var(--amber)" />
            <span>Session list unavailable: {sessionsError}</span>
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {sessions.length === 0 && !sessionsError && <div className="ws-card-sub">No browser session connected.</div>}
          {sessions.map((s) => (
            <div
              key={s.client_id}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                padding: "8px 12px",
                borderRadius: 10,
                background: "var(--bg-elevated)",
                border: "1px solid var(--border-subtle)",
              }}
            >
              <MonitorSmartphone size={15} />
              <strong>{s.name || "(unnamed)"}</strong>
              {s.client_id === clientId && <span className="badge badge-ok">this device</span>}
              <span className="badge">{s.device}</span>
              <span className="ws-card-sub mono">{s.client_id}</span>
              <span className="ws-card-sub" style={{ marginLeft: "auto" }}>
                last seen {formatTime(s.last_seen)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};
