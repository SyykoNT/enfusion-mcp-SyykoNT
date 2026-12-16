import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll } from "vitest";
import type { Config } from "../../src/config.js";

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

export const put = (path: string, text: string | Buffer) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

export const junction = (target: string, path: string) => symlinkSync(target, path, "junction");

export const ENTRY = { addon: "RT1Addon", componentClass: "RT1_TestComponent", method: "Bump", returnType: "int" };

export function fixture() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "emcp-rt-")));
  made.push(base);
  const profileRoot = join(base, "wb");
  const profile = join(profileRoot, "profile");
  const projects = join(base, "projects");
  mkdirSync(profile, { recursive: true });
  put(join(projects, "RT1Addon", "Scripts", "Game", "RT1", "Comp.c"), "class RT1_TestComponent : ScriptComponent\n{\n}\n");
  const allowFile = join(base, "allow.json");
  const allow = (value: unknown) => put(allowFile, typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  allow([ENTRY]);
  const config = { projectPath: projects, workbenchHost: "127.0.0.1", gamePath: "", workbenchPath: "", workshopPath: "" } as Config;
  const tokenDir = join(profile, "EnfusionMCP", "runtime");
  return { base, profileRoot, profile, projects, allowFile, allow, config, tokenDir };
}
export type Fixture = ReturnType<typeof fixture>;

export const redact = (text: string) => text.replace(/[0-9a-f]{32}/g, "<token>");
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const digestFile = (path: string) => (existsSync(path) ? digest(readFileSync(path)) : "no file");
export const refusal = (promise: Promise<unknown>) => promise.then(() => "resolved", (e: Error) => redact(e.message));

export function snapshot(dir: string): [path: string, content: string][] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .flatMap((name): [string, string][] => {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) return [[redact(`${path}\\`), ""], ...snapshot(path)];
      return [[redact(path), stat.isSymbolicLink() ? "link" : digestFile(path)]];
    });
}

export const list = (dir: string) => (existsSync(dir) ? readdirSync(dir).map(redact).sort() : []);
