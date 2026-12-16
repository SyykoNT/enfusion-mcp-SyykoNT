import type { Config } from "../config.js";

export const noLaneExeHint = (c: Partial<Pick<Config, "lane" | "workbenchLaneExe">> | undefined): string =>
  c?.lane && c.lane !== "W1" && !c.workbenchLaneExe
    ? `. Lane ${c.lane} has no exe named: add a ${c.lane} entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.`
    : "";
