import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/theme.css";
import { WorkspaceShell } from "./shell/WorkspaceShell";
import { initTheme } from "./shell/theme";

initTheme();

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            padding: 24,
            maxWidth: 720,
            margin: "0 auto",
            color: "var(--text-primary)",
            background: "var(--bg-canvas)",
            height: "100dvh",
            overflow: "auto",
          }}
        >
          <h2 style={{ marginTop: 0, color: "var(--red)" }}>Workshop OS UI Error</h2>
          <pre className="ws-pre">{this.state.error.stack || this.state.error.message}</pre>
          <button
            className="btn btn-primary"
            style={{ marginTop: 14 }}
            onClick={() => location.reload()}
          >
            Reload Page
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <WorkspaceShell />
    </AppErrorBoundary>
  </React.StrictMode>
);
