import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({ test: { maxWorkers: "50%", environment: "./tests/temp-environment.ts", setupFiles: ["tests/setup-memory.ts"], testTimeout: 120_000, hookTimeout: 60_000, exclude: [...configDefaults.exclude, ".worktrees/**"], env: { ENFUSION_WB_AUTOWATCH: "off" } } });
