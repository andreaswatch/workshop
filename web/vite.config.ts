import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";

/** Build identifier shown in the UI so stale bundles are easy to spot. */
function appBuildId(): string {
  let rev = "unknown";
  try {
    rev = execSync("git rev-parse --short HEAD", { cwd: process.cwd() }).toString().trim();
    if (execSync("git status --porcelain", { cwd: process.cwd() }).toString().trim()) {
      rev += "-dirty";
    }
  } catch {
    // Not a git checkout: keep "unknown".
  }
  return `${rev} · ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
}

/**
 * Remove Vite's default `crossorigin` (anonymous) attribute from same-origin <script>/<link> tags
 * so browsers always include HTTP Basic Auth credentials (e.g. behind Nginx Proxy Manager),
 * while preserving explicit `crossorigin="use-credentials"` (required for <link rel="manifest">).
 */
function stripCrossOrigin(): Plugin {
  return {
    name: "strip-crossorigin",
    transformIndexHtml(html) {
      return html.replace(/\s+crossorigin(?:="(?!use-credentials")[^"]*")?(?=[\s/>])/g, "");
    },
  };
}

export default defineConfig({
  plugins: [react(), stripCrossOrigin()],
  define: {
    __APP_BUILD__: JSON.stringify(appBuildId()),
  },
  // Serve assets under /api/ui/ so both updated and legacy agent_gateway.py route them to web_ui.
  base: "/api/ui/",
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8090",
        ws: true,
      },
      "/plugins": "http://127.0.0.1:8090",
      "/solidcraft": "http://127.0.0.1:8090",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
