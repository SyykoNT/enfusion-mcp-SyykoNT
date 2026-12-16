import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const root = new URL("../", import.meta.url);
const { workbenchBuilds } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const script = readFileSync(new URL("scripts/new-workbench-lane.ps1", root), "utf8");
const tables = [...script.matchAll(/^function New-StockLaneImage\([^\r\n]*\) \{\r?\n([\s\S]*?)^\}/gm)];
const rows = tables[0]?.[1].trim().split(/\r?\n/).filter(line => !/^\s*(?:#.*)?$/.test(line)) ?? [];
const pinned = rows.map(line => /^\s*New-LaneImage \$Stock \$Lane '([A-F0-9]{64})' @\(\d+, \d+\)\s*$/.exec(line)?.[1]);
if (tables.length !== 1 || !pinned.length || !pinned.every(Boolean) ||
    new Set(pinned).size !== pinned.length ||
    !Array.isArray(workbenchBuilds) || !isDeepStrictEqual([...workbenchBuilds].sort(), pinned.sort())) {
  console.error("REFUSED package.json workbenchBuilds does not match the pinned New-StockLaneImage table.");
  process.exitCode = 1;
}
