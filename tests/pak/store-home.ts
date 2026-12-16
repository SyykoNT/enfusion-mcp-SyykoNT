import { mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { expect } from "vitest";

let dir = "";
export function withTempHome<T extends object>(orig: T): T & { MCP_HOME: string } {
  dir = mkdtempSync(join(tmpdir(), "emcp-home-"));
  return { ...orig, MCP_HOME: dir };
}
export const tempHome = () => dir;

export async function assertStoreInTempHome(): Promise<void> {
  const { MCP_HOME } = await import("../../src/config.js");
  const store = resolve(MCP_HOME, "pak-text");
  expect(dir).not.toBe("");
  expect(store).toBe(join(dir, "pak-text"));
  expect(realpathSync(dir).startsWith(realpathSync(tmpdir()) + sep)).toBe(true);
  expect(store.startsWith(resolve(homedir(), ".enfusion-mcp") + sep)).toBe(false);
}
