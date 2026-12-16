import { spawnDetached, type SpawnIdentity } from "../../src/utils/process.js";
import type { StartHolder } from "../../src/utils/generic-proc.js";

export const fakeStart = async (): Promise<StartHolder> => ({
  alive: () => true,
  close: () => {},
  async spawn({ exe, args, cwd }) {
    const id: SpawnIdentity = {};
    return { kind: "spawned", pid: spawnDetached(exe, args, cwd, undefined, id), created: id.created };
  },
});
