import { afterEach, vi } from "vitest";
import { turn } from "./turn.js";

process.env.ENFUSION_SCAN_TRACE = "1";

afterEach(turn);

for (const k of ["DIR", "WORK_TREE", "INDEX_FILE", "OBJECT_DIRECTORY", "ALTERNATE_OBJECT_DIRECTORIES", "COMMON_DIR", "NAMESPACE", "PREFIX", "CEILING_DIRECTORIES", "DISCOVERY_ACROSS_FILESYSTEM"])
  delete process.env[`GIT_${k}`];

vi.mock("node:os", async (orig) => ({ ...(await orig<typeof import("node:os")>()), freemem: () => 16 * 2 ** 30 }));

vi.mock("../src/utils/battleye.js", async (orig) => {
  const m = await orig<typeof import("../src/utils/battleye.js")>();
  Object.assign(m.probe, { services: () => [], processes: () => [], modules: () => [], alive: () => true });
  return m;
});

vi.mock("../src/utils/process.js", async (orig) => {
  const m = await orig<typeof import("../src/utils/process.js")>();
  return { ...m, steamInSession: (...a: Parameters<typeof m.steamInSession>) => (a.length ? m.steamInSession(...a) : Promise.resolve(true)) };
});

vi.mock("../src/watchdog/popups.js", async (orig) => {
  const m = await orig<typeof import("../src/watchdog/popups.js")>();
  const none = { processes: async () => [], windows: async () => [] } as unknown as NonNullable<Parameters<typeof m.popupNotices>[2]>;
  return { ...m, popupNotices: (server: Parameters<typeof m.popupNotices>[0], config: Parameters<typeof m.popupNotices>[1], deps = none) => m.popupNotices(server, config, deps) };
});
