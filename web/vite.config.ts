import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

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

/** Copy Silero VAD worklet/model and ONNX Runtime WASM loader into dist/vad/ (and serve in dev). */
function copyVadAssets(): Plugin {
  const assets: Array<{ from: string; to: string; contentType: string }> = [
    { from: "node_modules/@ricky0123/vad-web/dist/vad.worklet.bundle.min.js", to: "vad.worklet.bundle.min.js", contentType: "application/javascript" },
    { from: "node_modules/@ricky0123/vad-web/dist/silero_vad_v5.onnx", to: "silero_vad_v5.onnx", contentType: "application/octet-stream" },
    { from: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs", to: "ort-wasm-simd-threaded.mjs", contentType: "application/javascript" },
    { from: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", to: "ort-wasm-simd-threaded.wasm", contentType: "application/wasm" },
  ];
  return {
    name: "copy-vad-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url || "").split("?")[0];
        const match = assets.find((a) => urlPath === `/api/ui/vad/${a.to}`);
        if (!match) return next();
        const filePath = path.resolve(process.cwd(), match.from);
        if (!fs.existsSync(filePath)) return next();
        res.setHeader("Content-Type", match.contentType);
        fs.createReadStream(filePath).pipe(res);
      });
    },
    closeBundle() {
      const outDir = path.resolve(process.cwd(), "dist/vad");
      fs.mkdirSync(outDir, { recursive: true });
      for (const asset of assets) {
        const src = path.resolve(process.cwd(), asset.from);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(outDir, asset.to));
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), stripCrossOrigin(), copyVadAssets()],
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
