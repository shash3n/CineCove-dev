import { defineConfig } from "vite";

export default defineConfig({
  publicDir: false,
  build: {
    ssr: "server/remote/main.ts",
    outDir: "dist-admission",
    target: "node22",
    rollupOptions: { output: { entryFileNames: "main.mjs" } },
  },
});
