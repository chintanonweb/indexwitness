import { defineConfig } from "vitest/config";

export default defineConfig({
  optimizeDeps: { exclude: ["node:sqlite"] },
  ssr: { external: ["node:sqlite"] },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});