// KADR live-dev config: hot-reload React sources, talk to the REAL Rust backend on :8788.
// Used only for interactive editing: `npx vite --config vite.dev.config.ts`.
// Production build still uses vite.config.ts (single-file bundle into ui/dist/index.html).
import path from "path";
import { fileURLToPath } from "url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5180,
    strictPort: true,
    watch: {
      // Only watch the real app sources; never descend into showcase mockups, Edge profiles or build output.
      ignored: [
        "**/showcase/**",
        "**/lab-mockups/**",
        "**/dist/**",
        "**/node_modules/**",
        "**/.edge-*/**",
        "**/*.tmpdir/**",
        "**/*.tmp",
      ],
    },
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8788",
        changeOrigin: false,
      },
    },
  },
});
