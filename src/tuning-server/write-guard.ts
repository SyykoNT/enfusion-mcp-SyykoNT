import type { Config } from "../config.js";
import { resolveWriteAddon } from "../utils/game-paths.js";

export function writeRefusal(config: Config, addonPath: string): string | null {
  const r = resolveWriteAddon(config, { projectPath: addonPath });
  return "error" in r ? r.error : null;
}
