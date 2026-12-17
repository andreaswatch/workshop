import React from "react";
import ReactDOM from "react-dom/client";
import "./styles/theme.css";
import { WorkspaceShell } from "./shell/WorkspaceShell";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <WorkspaceShell />
  </React.StrictMode>
);
