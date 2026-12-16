import { describe, expect, it } from "vitest";
import { PID, harness } from "./reload-harness.js";

const NETSTAT = `  TCP    0.0.0.0:5775    0.0.0.0:0    LISTENING    ${PID}\r\n`;

describe("wb_reload preflight", () => {
  it("refuses with a world open that no watcher answers, before any window read", async () => {
    const h = harness();
    h.state.mode = "edit";
    let read = 0;
    h.client.worldProbe = { netstat: async () => NETSTAT, titles: async () => (read++, { wins: [] }) };
    h.client.watcherAnswers = () => false;
    const r = await h.reload();
    expect(r.content[0].text).toMatch(/^Reload not sent: a world is open in Workbench.*\(no watcher on this Workbench can answer it\)/);
    expect([h.sent, read]).toEqual([["EMCP_WB_GetState"], 0]);
  });

  it("refuses with a world open whose saved state cannot be read", async () => {
    const h = harness();
    h.state.mode = "edit";
    h.client.worldProbe = { netstat: async () => NETSTAT, titles: async () => ({ unavailable: "unread" }) };
    const r = await h.reload();
    expect(r.content[0].text).toMatch(/^Reload refused: a world is open and its World Editor title could not be read as saved \(unread\), so unsaved edits cannot be ruled out/);
    expect(h.count("marker")).toBe(0);
  });

  it("refuses in Play and sends nothing but the mode read", async () => {
    const h = harness();
    h.state.mode = "game";
    const r = await h.reload();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Reload refused: Workbench is in play mode .*Pass force=true/);
    expect(h.sent).toEqual(["EMCP_WB_GetState"]);
  });

  it("refuses on an unsaved world and on an open menu", async () => {
    const h = harness();
    h.client.worldProbe = { netstat: async () => NETSTAT, titles: async () => ({ wins: [{ cls: "x", text: "World Editor - A/Worlds/W.ent*" }] }) };
    expect((await h.reload()).content[0].text).toMatch(/^Reload refused: the world open in Workbench \(A\/Worlds\/W\.ent\) has unsaved changes.*"Reload world"/);
    h.client.worldProbe = { netstat: async () => NETSTAT, titles: async () => ({ wins: [{ cls: "x", text: "World Editor - A/Worlds/W.ent" }, { cls: "#32768", text: "" }] }) };
    expect((await h.reload()).content[0].text).toMatch(/^Reload refused: a menu is open in Workbench PID 4242/);
    expect(h.count("marker")).toBe(0);
  });

  it("refuses when the mode read times out", async () => {
    const h = harness();
    h.client.probeMode = async () => "timeout";
    expect((await h.reload()).content[0].text).toMatch(/^Reload refused: Workbench gave no readable mode within 3 s/);
    expect(h.count("marker")).toBe(0);
  });

  it("refuses when the mode cannot be read", async () => {
    const h = harness();
    h.client.probeMode = async () => "unknown";
    expect((await h.reload()).content[0].text).toMatch(/^Reload refused: Workbench gave no readable mode/);
  });

  it("refuses while a layer this MCP created is not saved, even with a clean title", async () => {
    const h = harness();
    h.client.worldProbe = { netstat: async () => NETSTAT, titles: async () => ({ wins: [{ cls: "x", text: "World Editor - A/Worlds/W.ent" }] }) };
    (h.client as unknown as { layerMark: unknown }).layerMark = { pid: 4242, layers: [{ file: "C:/nowhere/x.layer", before: "absent" }] };
    expect((await h.reload()).content[0].text).toMatch(/^Reload refused: a layer this MCP created is not saved yet/);
    expect(h.count("marker")).toBe(0);
  });

  it("holds the reload lock while the preflight runs", async () => {
    const h = harness();
    let go!: (m: "edit") => void;
    h.client.probeMode = () => new Promise((r) => (go = r));
    const first = h.reload();
    await new Promise((r) => setTimeout(r, 0));
    expect((await h.reload()).content[0].text).toMatch(/Reload refused/);
    h.client.probeMode = async () => "play";
    go("edit");
    await first;
    expect((await h.reload()).content[0].text).toMatch(/play mode/);
  });

  it("force=true skips the preflight", async () => {
    const h = harness();
    h.state.mode = "game";
    h.finishes();
    const r = await h.reload("scripts", true);
    expect(r.content[0].text).toMatch(/^\*\*Reload started after this request: finished/);
    expect(h.sent).not.toContain("EMCP_WB_GetState");
  });
});
