import { afterAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sys = vi.hoisted(() => ({ lookup: () => {}, self: () => {} }));
vi.mock("../../src/utils/process.js", async (orig) => ({
  ...(await orig<typeof import("../../src/utils/process.js")>()),
  processInfo: (pid: number) => (sys.self(), { pid, ppid: 1, cmd: "", created: 5000 }),
}));
vi.spyOn(process, "kill").mockImplementation(() => {
  sys.lookup();
  throw Object.assign(new Error("no such process"), { code: "ESRCH" });
});

const { pidInstanceFile, workbenchIdentity, writeInstance } = await import("../../src/utils/instances.js");

const root = mkdtempSync(join(tmpdir(), "emcp-snapshot-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const base = { kind: "workbench", name: "default", pid: 70, port: 5775, created: 7000, startedAt: 7000, exe: "wb.exe", ownerPid: 10, ownerStartedAt: 1000, ownerCreated: 1000, profile: "a" };
const record = (over: Record<string, unknown> = {}) => writeInstance(pidInstanceFile(root, 70), { ...base, ...over } as never);
const judge = () => workbenchIdentity(70, root, { pid: 70, ppid: 1, cmd: "", created: 7000 }, undefined, "a");
const changed = { owned: false, why: "the launch record changed or could not be read again" };

describe("workbenchIdentity judges one record across its lookups", () => {
  it("I5 a change during the lookup of this MCP's own creation time: refused", () => {
    record({ ownerPid: process.pid, ownerCreated: 5000 });
    sys.self = () => record({ ownerPid: process.pid, ownerCreated: 5000, profile: "b" });
    expect(judge()).toEqual(changed);
    sys.self = () => {};
  });

  it("an unchanged record of an ended owner is owned", () => {
    record();
    sys.lookup = () => {};
    expect(judge()).toMatchObject({ owned: true, why: "started by an MCP that has ended" });
  });

  it.each<[string, unknown]>([
    ["kind", "client"], ["pid", 71], ["created", 7001], ["ownerPid", 11], ["ownerCreated", 1001], ["profile", "b"], ["profile", undefined], ["port", 5776],
  ])("I5 %s becomes %s during the lookup: refused", (field, value) => {
    record();
    sys.lookup = () => record({ [field]: value });
    expect(judge()).toEqual(changed);
  });

  it.each<[string, () => void]>([
    ["gone", () => rmSync(pidInstanceFile(root, 70))],
    ["truncated", () => writeFileSync(pidInstanceFile(root, 70), '{"kind":')],
    ["null", () => writeFileSync(pidInstanceFile(root, 70), "null")],
  ])("I5 the record is %s on the second read: refused", (_n, spoil) => {
    record();
    sys.lookup = spoil;
    expect(judge()).toEqual(changed);
  });
});
