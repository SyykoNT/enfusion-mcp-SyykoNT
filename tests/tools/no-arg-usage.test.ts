import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools } from "../../src/server.js";
import { loadConfig } from "../../src/config.js";
import { rmSync } from "../helpers/rm-tree.js";

const root = mkdtempSync(join(tmpdir(), "emcp-noarg-"));
const projects = join(root, "projects");
mkdirSync(join(projects, "NoGproj", "Scripts"), { recursive: true });
mkdirSync(join(projects, "Good"), { recursive: true });
writeFileSync(join(projects, "Good", "addon.gproj"), 'GameProject {\n ID "Good"\n GUID "1234567812345678"\n}\n');

describe("calls with no arguments", () => {
  let client: Client;
  beforeAll(async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, { ...loadConfig(), coalitionTools: true, projectPath: projects, workbenchPath: join(root, "no-wb"), workbenchPort: 1 });
    client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
  });
  afterAll(async () => {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  });
  const call = async (name: string, args?: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    return { isError: !!r.isError, text: (r.content as { text: string }[]).map((c) => c.text).join("\n") };
  };

  it.each(["script_check", "mission_preflight", "mod"])("%s {} returns usage at once and runs nothing", async (tool) => {
    for (const args of [{}, undefined, { full: true }]) {
      const started = Date.now();
      const r = await call(tool, args);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(new RegExp(`^${tool} needs arguments: nothing was compiled, launched or scanned\\.`));
      expect(r.text).toContain(`Example: ${tool} {`);
    }
  });

  it("mod validate refuses a folder with no .gproj, the projects root included", async () => {
    const folder = await call("mod", { action: "validate", projectPath: join(projects, "NoGproj") });
    expect(folder.isError).toBe(true);
    expect(folder.text).toMatch(/no \.gproj/);
    const rootCall = await call("mod", { action: "validate" });
    expect(rootCall.isError).toBe(true);
    expect(rootCall.text).toMatch(/no \.gproj/);
    expect(rootCall.text).not.toMatch(/Validation Report/);
  });

  it("mod validate still checks an addon folder", async () => {
    const r = await call("mod", { action: "validate", addonName: "Good" });
    expect(r.text).toMatch(/Validation Report: Good/);
  });
});
