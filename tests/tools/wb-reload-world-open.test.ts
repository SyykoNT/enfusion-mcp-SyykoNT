import { afterEach, describe, expect, it } from "vitest";
import { playConfirm } from "../../src/tools/wb-editor.js";
import { reloadScripts, runReload } from "../../src/tools/wb-reload.js";
import type { WinInfo } from "../../src/watchdog/signals.js";
import { dialogKind } from "../../src/watchdog/signals.js";
import { PID, harness } from "./reload-harness.js";

const owner = { pid: PID, created: 1, gproj: "x" };

describe("a script reload with a world open", () => {
  it.each(["edit", "unknown"])("is refused before anything is sent when no watcher can answer the leak assert (mode %s)", async (mode) => {
    const h = harness();
    h.state.mode = mode;
    h.client.watcherAnswers = () => false;
    const r = await runReload(h.client, owner);
    expect(r.heading).toMatch(/^Reload not sent: a world is open in Workbench.*\(no watcher on this Workbench can answer it\)\. Check the scripts without a reload with script_check/);
    expect(h.sent).toEqual(["EMCP_WB_GetState"]);
  });

  it("is sent when the watcher on this Workbench answers the leak assert, and asks the watcher about exactly that assert", async () => {
    const h = harness();
    h.state.mode = "edit";
    const asked: { run: { pid: number; created: number }; dialogs: WinInfo[] }[] = [];
    h.client.watcherAnswers = (run, dialogs) => (asked.push({ run, dialogs }), true);
    h.finishes();
    const r = await h.reload("scripts", true);
    expect(r.content[0].text).toMatch(/finished/);
    expect(asked[0].run.pid).toBe(PID);
    expect(asked[0].dialogs.map((w) => dialogKind(w))).toEqual(["leak_assert"]);
  });

  it("is not sent when the watcher stops before ReloadScripts", async () => {
    const h = harness();
    h.state.mode = "edit";
    let asked = 0;
    h.client.watcherAnswers = () => ++asked === 1;
    const r = await runReload(h.client, owner);
    expect(r.heading).toMatch(/^Reload not sent: the watcher on this Workbench stopped before ReloadScripts/);
    expect(h.count("ReloadScripts")).toBe(0);
  });

  it("is refused by the preflight when no World Editor title is read", async () => {
    const h = harness();
    h.state.mode = "edit";
    h.client.worldProbe = { ...h.client.worldProbe, titles: async () => ({ wins: [{ cls: "Qt683QWindowIcon", text: "Enfusion Workbench" }] }) };
    const r = await h.reload();
    expect(r.content[0].text).toMatch(/^Reload refused: a world is open and its World Editor title could not be read as saved/);
    expect(h.count("marker")).toBe(0);
  });

  it("is sent with no world open even without a watcher", async () => {
    const h = harness();
    h.state.mode = "no_world";
    h.client.watcherAnswers = () => false;
    h.finishes();
    expect((await h.reload("scripts", true)).content[0].text).toMatch(/finished/);
  });

  it("is refused by the tuning server's direct reload when no watcher answers", async () => {
    const sent: string[] = [];
    const client = { call: async (fn: string) => (sent.push(fn), { status: "ok", mode: "edit" }), noteMode: () => "edit" as const, watcherAnswers: () => false, portOwnerInfo: async () => ({ pid: PID, created: 1 }) };
    await expect(reloadScripts(client as never)).rejects.toThrow(/a world is open in Workbench/);
    expect(sent).toEqual(["EMCP_WB_GetState"]);
  });
});

describe("wb_play confirms Play by the mode it reads afterwards", () => {
  const ms = playConfirm.ms;
  afterEach(() => void (playConfirm.ms = ms));

  it("says Play started once the mode reads play", async () => {
    const h = harness();
    h.finishes();
    const r = await h.play(false);
    expect(r.content[0].text).toMatch(/^\*\*Play Mode Started\*\*/);
  });

  it("does not say Play started while the mode still reads edit", async () => {
    const h = harness();
    h.state.afterPlay = "edit";
    playConfirm.ms = 0;
    h.finishes();
    const r = await h.play(true);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^\*\*Play not confirmed\*\*[\s\S]*mode read edit[\s\S]*call wb_play again without reload/);
    expect(r.content[0].text).not.toContain("Play Mode Started");
  });
});
