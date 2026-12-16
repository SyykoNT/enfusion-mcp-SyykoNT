import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { findEngineBlock } from "./et-engine-block.js";

export const VEHICLES_SUBPATH = "Prefabs/Vehicles";

function collectEtFiles(absDir: string, relPrefix: string, out: string[]): void {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const abs = join(absDir, entry.name);
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      collectEtFiles(abs, rel, out);
    } else if (entry.isFile() && entry.name.endsWith(".et")) {
      out.push(rel);
    }
  }
}

export interface DiscoveredVehicle {
  path: string;
  hasEngineBlock: boolean;
}

export function listVehicles(addonPath: string): DiscoveredVehicle[] {
  const base = join(addonPath, ...VEHICLES_SUBPATH.split("/"));
  if (!existsSync(base) || !statSync(base).isDirectory()) return [];

  const candidates: string[] = [];
  collectEtFiles(base, VEHICLES_SUBPATH, candidates);

  return candidates.sort().map((rel) => {
    let hasEngineBlock = false;
    try {
      hasEngineBlock =
        findEngineBlock(readFileSync(join(addonPath, ...rel.split("/")), "utf-8")) !== null;
    } catch {
      hasEngineBlock = false;
    }
    return { path: rel, hasEngineBlock };
  });
}

export function vehicleEtPath(addonPath: string, relPath: string): string {
  return join(addonPath, ...relPath.split("/"));
}

export function isInsideAddon(addonPath: string, filePath: string): boolean {
  try {
    const rel = relative(realpathSync(addonPath), realpathSync(filePath));
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  } catch {
    return false;
  }
}

export function isSafeVehicleRelPath(relPath: string): boolean {
  if (relPath.includes("\\")) return false;
  if (relPath.includes("..")) return false;
  if (relPath.startsWith("/")) return false;
  if (relPath.includes(":")) return false;
  if (!relPath.startsWith(`${VEHICLES_SUBPATH}/`)) return false;
  return relPath.endsWith(".et");
}
