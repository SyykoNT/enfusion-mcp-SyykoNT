import { dirname, relative } from "node:path";
import { findGproj } from "./game-paths.js";

export function addonForm(raw: string): { addon?: string; path: string } {
  const m = /^\$([^:\\/]+):(.*)$/s.exec(raw);
  return m ? { addon: m[1], path: m[2] } : { path: raw };
}

export function addonOfFile(abs: string): { dir: string; path: string } | undefined {
  for (let d = dirname(abs); dirname(d) !== d; d = dirname(d)) {
    if (findGproj(d)) return { dir: d, path: relative(d, abs).replace(/\\/g, "/") };
  }
  return undefined;
}
