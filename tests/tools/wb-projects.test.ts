import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { registerWbProjects } from "../../src/tools/wb-projects.js";

type Result = { content: { text: string }[]; isError?: boolean };
const root = mkdtempSync(join(tmpdir(), "emcp-locate-"));
const projects = join(root, "projects"), workshop = join(root, "workshop");
const loose = join(projects, "Dep"), packed = join(workshop, "Dep_AAAAAAAAAAAAAAA1"), child = join(loose, "Child");
const slashed = (p: string) => `${p.replace(/\\/g, "/")}/`;

beforeAll(() => {
  for (const [dir, guid] of [[loose, "AAAAAAAAAAAAAAA1"], [packed, "AAAAAAAAAAAAAAA1"], [child, "AAAAAAAAAAAAAAA2"]]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "addon.gproj"), `GameProject {\n ID "${dir === child ? "Child" : "Dep"}"\n GUID "${guid}"\n TITLE "Dep"\n}\n`);
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function locate(name: string, loaded: string, message = "Could not find active project") {
  let tool!: (a: Record<string, unknown>) => Promise<Result>;
  const client = {
    state: { connected: true, mode: "edit" },
    call: async (_f: string, { path }: { path: string }, o?: { tolerateErrorStatus?: boolean }) =>
      !o?.tolerateErrorStatus ? Promise.reject(new Error("error status")) :
      loaded && path.includes(slashed(loaded)) ? { status: "OK", projectName: "Dep", projectPath: slashed(loaded) } : { status: "ERROR", message },
  };
  registerWbProjects({ registerTool: (_n: string, _d: unknown, h: typeof tool) => { tool = h; } } as never, client as never, { projectPath: projects, workshopPath: workshop, gamePath: join(root, "game") } as Config);
  return tool({ action: "locate", name });
}

describe("wb_projects locate", () => {
  it("finds the loaded copy, whichever it is", async () => {
    for (const dir of [loose, packed]) expect((await locate("Dep", dir)).content[0].text).toContain(slashed(dir));
  });
  it("does not report the addon around the folder asked for", async () => {
    const r = await locate(child, loose);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("instead");
  });
  it("passes on what Workbench answered", async () => {
    const r = await locate("Dep", "", "Project query unavailable");
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("Project query unavailable");
  });
});
