import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { spikeSignaling } from "./scripts/spike-signaling";
// Serve the optional engine from the same origin; no CDN or media requests.
const engine = {
  name: "local-ffmpeg-core",
  configureServer(server: any) {
    server.middlewares.use("/ffmpeg", (req: any, res: any, next: any) => {
      const name = req.url?.split("?")[0];
      if (!["/ffmpeg-core.js", "/ffmpeg-core.wasm"].includes(name))
        return next();
      res.setHeader(
        "Content-Type",
        name.endsWith(".wasm") ? "application/wasm" : "text/javascript",
      );
      res.end(
        readFileSync(
          new URL(
            `./node_modules/@ffmpeg/core/dist/esm${name}`,
            import.meta.url,
          ),
        ),
      );
    });
  },
  generateBundle(this: any) {
    for (const name of ["ffmpeg-core.js", "ffmpeg-core.wasm"])
      this.emitFile({
        type: "asset",
        fileName: `ffmpeg/${name}`,
        source: readFileSync(
          new URL(
            `./node_modules/@ffmpeg/core/dist/esm/${name}`,
            import.meta.url,
          ),
        ),
      });
  },
};
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const spike = env.VITE_REMOTE_STREAMING_SPIKE === "true";
  return {
    plugins: [
      react(),
      tailwindcss(),
      engine,
      spikeSignaling(spike && !env.VITE_REMOTE_ADMISSION_URL?.trim(), env),
      {
        name: "remote-spike-gate",
        configureServer(server) {
          if (!spike)
            server.middlewares.use("/remote-spike", (_req, res) => {
              res.statusCode = 404;
              res.end("Remote streaming spike is disabled");
            });
        },
      },
    ],
    base: "./",
    // Peer sessions live in page memory. Keep remote test devices stable while
    // source files change; refresh both peers explicitly to pick up edits.
    server: { hmr: spike ? false : undefined },
    optimizeDeps: { exclude: ["@ffmpeg/ffmpeg"], include: ["qrcode"] },
    build: {
      rollupOptions: {
        input: spike
          ? [
              "index.html",
              "remote-spike/index.html",
              "remote-spike/watch/index.html",
            ]
          : "index.html",
      },
    },
  };
});
