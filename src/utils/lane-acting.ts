import type { Config } from "../config.js";

export const LANE_TOOLS = "On lane copies, wb_close with save=false and a clean world or no world, runtime inspection and calls, and pinned NET API tools can act only on the run this session started with wb_launch.";

export const LANE_BIND_RECOVERY = "If Workbench is still running, save and close it from its UI or the session that owns it, then use wb_launch here.";

export const LANE_GUIDANCE = "A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.";

export const laneActingRefusal = (config: Pick<Config, "lane"> | undefined, act = "this action", noFiles = true, route = ""): string | undefined =>
  config?.lane && config.lane !== "W1" ? `Refused on lane ${config.lane}: ${act} is not available on lane copies in this version. Nothing was sent to Workbench.${noFiles ? " Nothing was written." : ""}${route ? ` ${route}` : ""} ${LANE_GUIDANCE}` : undefined;

export const isLiftedLane = (config: Pick<Config, "lane"> | undefined): boolean => /^W[2-9]$/.test(config?.lane ?? "");

export const profileLaneCloseRefusal = (config: Pick<Config, "lane" | "profile">): string | undefined =>
  config.profile !== undefined && isLiftedLane(config)
    ? laneActingRefusal(config, "wb_close under a profile", true, "Close it in Workbench, or use wb_close with save=false from a stdio session on this lane if that session owns the run.")
    : undefined;

export function laneMismatch(config: Pick<Config, "lane">, record: { lane?: string }): string | undefined {
  const { lane } = record;
  if (isLiftedLane(config) ? lane === config.lane : lane === undefined || lane === "W1") return undefined;
  if (lane !== undefined) return `the launch record is lane ${lane}'s, not this one's`;
  return "the launch record names no lane; close it in Workbench";
}

export const laneFileRefusal = (config: Pick<Config, "lane">, act = "writing files"): string | undefined =>
  isLiftedLane(config) ? laneActingRefusal(config, act) : undefined;

const READS: Record<string, true | string[]> = {
  EMCP_WB_Ping: true, EMCP_WB_GetState: true, EMCP_WB_ListEntities: true, EMCP_WB_GetEntity: true, EMCP_WB_GetCameraPos: true,
  EMCP_WB_ReadProps: true, GetResourceInfo: true, LocateProject: true, GetLoadedProjects: true, GetPrefabGUID: true,
  IsWorkbenchRunning: true, IsWorldEditorRunning: true, ValidateScripts: true,
  EMCP_WB_EditorControl: ["worldInfo"],
  EMCP_WB_CoaPlace: ["capabilities", "context"],
  EMCP_WB_ModifyEntity: ["getProperty", "listProperties", "listArrayItems", "getWorldTransform"],
  EMCP_WB_SelectEntity: ["getSelected"],
  EMCP_WB_Components: ["list"],
  EMCP_WB_Layers: ["list", "getActive", "getEntityLayer", "isVisible", "getInfo"],
  EMCP_WB_Localization: ["getTable", "listLanguages"],
  EMCP_WB_ScriptEditor: ["getCurrentFile", "getLine", "getLinesCount"],
  EMCP_WB_Terrain: ["getHeight", "getBounds"],
  EMCP_WB_Clipboard: ["hasCopied"],
  EMCP_WB_Prefabs: ["getAncestor"],
};

export function isRead(apiFunc: string, params: Record<string, unknown>): boolean {
  const reads = Object.hasOwn(READS, apiFunc) ? READS[apiFunc] : undefined;
  return reads === true || reads?.includes(String(params.action)) === true;
}

type LanePeerCheck = (peer: object, profile: string | undefined, lane: string | undefined) => boolean;
let issuedPeer: LanePeerCheck | undefined;

export const setLanePeerCheck = (check: LanePeerCheck): void => {
  issuedPeer = check;
};

export function netRefusal(config: (Pick<Config, "lane"> & Partial<Pick<Config, "profile">>) | undefined, apiFunc: string, params: Record<string, unknown>, peer?: object): string | undefined {
  const held = laneActingRefusal(config, apiFunc, false);
  if (!held) return undefined;
  if (isRead(apiFunc, params)) return undefined;
  return peer && isLiftedLane(config) && issuedPeer?.(peer, config?.profile, config?.lane) ? undefined : held;
}

type LiveAddonCheck = (config: Config, paths: string[]) => string | undefined;
let liveAddon: LiveAddonCheck | undefined;

export const setLiveAddonCheck = (check: LiveAddonCheck): void => {
  liveAddon = check;
};

export function profileLiveWriteRefusal(config: Config, paths: string[]): string | undefined {
  return liveAddon ? liveAddon(config, paths) : "The live addon check is not registered.";
}

export function liveWriteRefusal(config: Config, ...paths: string[]): string | undefined {
  const held = laneActingRefusal(config, "writing files");
  if (!held) return undefined;
  if (!liveAddon) return held;
  const why = liveAddon(config, paths);
  return why === undefined ? undefined : `${why} ${held}`;
}
