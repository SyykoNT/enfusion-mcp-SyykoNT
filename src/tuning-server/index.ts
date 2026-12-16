import { join } from "node:path";
import { loadConfig } from "../config.js";
import { tuningEntry } from "./entry.js";
import { writeRefusal } from "./write-guard.js";
import { WorkbenchClient } from "../workbench/client.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { baseReader } from "../tools/config-override.js";

const config = loadConfig();
const addonName = process.env.ENFUSION_TUNING_ADDON || "RoadForger";
const addonPath = join(config.projectPath, addonName);
const port = process.env.ENFUSION_TUNING_PORT ? parseInt(process.env.ENFUSION_TUNING_PORT, 10) : 5790;

const allowWrite = process.env.ENFUSION_TUNING_READONLY !== "1";

const refusal = allowWrite ? writeRefusal(config, addonPath) : null;
if (refusal) {
  console.error(`${refusal}\nThe tuning server did not start. Set ENFUSION_TUNING_ADDON to your own addon, or ENFUSION_TUNING_READONLY=1 to view without writing.`);
  process.exit(1);
}

const postWrite = process.env.ENFUSION_TUNING_POST_WRITE || "rebuild";

const wbClient = new WorkbenchClient(config.workbenchHost, config.workbenchPort, config);

const usePaks = !config.extractedPath && PakVirtualFS.get(config.gamePath) !== null;
const baseData = config.extractedPath
  ? `extracted ${config.extractedPath}`
  : usePaks
    ? `paks ${config.gamePath}`
    : "(neither an extracted folder nor game paks found, so inherited values will show as unresolved)";

const server = tuningEntry(config, wbClient, { name: addonName, path: addonPath }, allowWrite, postWrite, usePaks ? baseReader(config) : undefined);
server.listen(port, "127.0.0.1", () => {
  console.log(`Vehicle tuning server: http://127.0.0.1:${port}`);
  console.log(`  addon:      ${addonName}`);
  console.log(`  path:       ${addonPath}`);
  console.log(`  mode:       ${allowWrite ? "read-write, close the prefab's Prefab Edit tab before applying" : "READ-ONLY (ENFUSION_TUNING_READONLY=1)"}`);
  console.log(`  after write: ${postWrite}${postWrite === "scripts" ? " (the reply waits for the reload, up to 180 s)" : ""}`);
  console.log(`  base data:  ${baseData}`);
  console.log(`  Set ENFUSION_TUNING_ADDON to point at a different addon, ENFUSION_TUNING_PORT to change the port.`);
});
