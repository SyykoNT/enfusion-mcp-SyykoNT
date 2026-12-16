import { win32 } from "node:path";
import type { Config } from "../config.js";
import { findPids } from "./process.js";

export const STOCK_WORKBENCH_EXE = "ArmaReforgerWorkbenchSteamDiag.exe";

export const isStockImage = (exe: string | undefined): boolean =>
  !!exe && win32.isAbsolute(exe) && win32.basename(exe).toLowerCase() === STOCK_WORKBENCH_EXE.toLowerCase();

type Lanes = Pick<Config, "workbenchLaneExes">;

export function workbenchImages(config?: Lanes): string[] {
  const names = new Map<string, string>();
  for (const name of [STOCK_WORKBENCH_EXE, ...(config?.workbenchLaneExes ?? []).map((exe) => win32.basename(exe))]) {
    if (name && !names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
  }
  return [...names.values()];
}

export function isWorkbenchCmd(cmd: string | undefined, config?: Lanes): boolean {
  const m = cmd?.trimStart().match(/^(?:"([^"]*)"(?=\s|$)|(?!")(.*?\.exe(?=\s|$)|\S+))/is);
  if (!m) return false;
  const name = win32.basename(m[1] ?? m[2]);
  if (/[^\x00-\x7f]/.test(name)) return false;
  return workbenchImages(config).some((image) => image.toLowerCase() === name.toLowerCase());
}

export const findWorkbenchPids = (config?: Lanes, checked = false): number[] =>
  [...new Set(workbenchImages(config).flatMap((image) => checked ? findPids(image, true) : findPids(image)))];
