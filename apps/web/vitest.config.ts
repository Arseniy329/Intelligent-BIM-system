import { defineConfig } from "vitest/config";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDirectory = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "@": rootDirectory,
    },
  },
  test: {
    environment: "node",
    // Concurrent jsdom startup on Windows can starve viewer and interaction tests.
    ...(process.platform === "win32" ? { maxWorkers: 3 } : {}),
  },
});
