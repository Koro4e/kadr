import path from "path";
import { fileURLToPath } from "url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
  server: {
    proxy: {
      // API живёт на 8788 (см. README: serve --port 8788). Можно переопределить через VITE_API.
      "/api": process.env.VITE_API ?? "http://127.0.0.1:8788",
    },
    watch: {
      // Профили Edge/CDP и скриншоты агентов лежат внутри ui/showcase — не даём
      // chokidar падать на залоченных cache.db (EBUSY) и не грузить watcher впустую.
      ignored: [
        "**/showcase/**",
        "**/design-review/**",
        "**/.edge/**",
        "**/dist/**",
        "**/.App.tsx.*", // atomic-save tmpdir от редактора агентов: fs.watch на Windows ловит EBUSY
      ],
      // На Windows нативные fs.watch-хендлы падают с EBUSY/EPERM на tmp-файлах,
      // которые создают агенты при атомарной записи App.tsx. Polling без fs.watch — надёжнее.
      usePolling: true,
      interval: 250,
    },
  },
});
