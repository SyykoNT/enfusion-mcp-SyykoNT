import { toolsetsRefusal } from "./toolsets.js";

const NAMES = ["ENFUSION_WORKBENCH_LANE", "ENFUSION_LANES_FILE", "ENFUSION_WORKBENCH_PORT", "ENFUSION_PROFILES_FILE"];

export function startupRefusal(env: NodeJS.ProcessEnv = process.env): string {
  const refusal = toolsetsRefusal(env);
  if (refusal !== undefined) return refusal;
  const set = NAMES.filter((name) => env[name]);
  return (
    "The server's config could not be loaded: a lane, lanes file, port or profile setting was refused. " +
    (set.length ? `Set in the environment: ${set.join(", ")}. ` : "") +
    "For one Workbench, remove ENFUSION_WORKBENCH_LANE, ENFUSION_LANES_FILE and ENFUSION_WORKBENCH_PORT from this server's settings, " +
    'give every profile "lane": "W1" with no lanes file or unset ENFUSION_PROFILES_FILE, then restart the MCP.'
  );
}
