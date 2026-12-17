import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Remove Vite's default `crossorigin` attribute from same-origin <script>/<link> tags
 * so browsers always include HTTP Basic Auth credentials (e.g. behind Nginx Proxy Manager).
 */
function stripCrossOrigin(): Plugin {
  return {
    name: "strip-crossorigin",
    transformIndexHtml(html) {
      return html.replace(/\s+crossorigin(?:="[^"]*")?/g, "");
    },
  };
}

export default defineConfig({
  plugins: [react(), stripCrossOrigin()],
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
