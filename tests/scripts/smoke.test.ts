import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script without types
import { afterLiveFailure, again, check, fill, liveRefusal } from "../../scripts/smoke.mjs";

const reply = (text: string, isError = false) => ({ isError, content: [{ type: "text", text }] });

describe("smoke script", () => {
  it.skipIf(process.platform !== "win32")("fills placeholders, longest first, and skips a case whose placeholder has no value", () => {
    const c = { args: { gprojPath: "$ADDON_DIR/addon.gproj", addon: "$ADDON", worldPath: "$WORLD" }, match: "^$WORLD_FILE$" };
    expect(fill(c, "C:\\a\\Scratch", "Worlds/Arland.ent")).toEqual({
      args: { gprojPath: "C:\\a\\Scratch/addon.gproj", addon: "Scratch", worldPath: "Worlds/Arland.ent" },
      match: expect.any(String),
    });
    expect(check(fill(c, "C:\\a\\Scratch", "Worlds/Arland.ent"), reply("C:/a/Scratch/Worlds/Arland.ent"), 1).problems).toEqual([]);
    expect(check(fill(c, "C:\\a\\Scratch", "Worlds/Arland.ent"), reply("C:/a/Other/Worlds/Arland.ent"), 1).problems).toHaveLength(1);
    expect(fill(c, undefined, "Worlds/Arland.ent")).toBeUndefined();
    expect(fill({ args: { query: "x" } }, undefined)).toEqual({ args: { query: "x" } });
  });

  it.skipIf(process.platform !== "win32")("takes any folder name literally, in arguments and in patterns", () => {
    for (const name of ["My$&Mod", "A$'B", "Mod(2)", "Mod[", "x$WORLD"]) {
      const c = fill({ tool: "t", args: { dir: "$ADDON_DIR", reads: [{ addon: "$ADDON" }] }, match: "^$ADDON$" }, `C:\\p\\${name}`);
      expect(c.args, name).toEqual({ dir: `C:\\p\\${name}`, reads: [{ addon: name }] });
      expect(check(c, reply(name), 1).problems, name).toEqual([]);
    }
  });

  it("a call that threw fails even a case that expects an error", () => {
    expect(check({ tool: "t", expect: "error" }, { threw: true, content: [{ type: "text", text: "closed" }] }, 1).problems).toHaveLength(1);
  });

  it("--live needs its addon and world, runs whole, and after a failure only closes what it launched", () => {
    const env = { SMOKE_ADDON_DIR: "C:\\a", SMOKE_WORLD: "Worlds/a.ent" };
    expect(liveRefusal(env)).toBeUndefined();
    expect(liveRefusal(env, "wb_close")).toMatch(/--only/);
    expect(liveRefusal({ SMOKE_WORLD: "w" })).toMatch(/SMOKE_ADDON_DIR/);
    expect(afterLiveFailure({ tool: "wb_launch" }, false)).toEqual([]);
    const [close] = afterLiveFailure({ tool: "wb_close", args: { save: false } }, true);
    expect(close).toMatchObject({ tool: "wb_close", args: { force: true } });
    expect(afterLiveFailure(close, true)).toEqual([]);
  });

  it("checks outcome, match, not and time", () => {
    expect(check({ tool: "t" }, reply("fine"), 10).problems).toEqual([]);
    expect(check({ tool: "t" }, reply("bad", true), 10).problems).toEqual(["expected success, got an error"]);
    expect(check({ tool: "t", expect: "error" }, reply("fine"), 10).problems).toEqual(["expected an error, got success"]);
    expect(check({ tool: "t", expect: "any", match: "^ok" }, reply("x\nok"), 10).problems).toEqual([]);
    expect(check({ tool: "t", not: "-32602" }, reply("MCP error -32602"), 10).problems).toEqual(["reply matches /-32602/"]);
    expect(check({ tool: "t", ms: 5 }, reply("fine"), 10).problems).toEqual(["took 10 ms, limit 5"]);
  });

  it("ships case files that parse and name a row for every pending case", () => {
    for (const file of ["offline", "live"]) {
      const cases = JSON.parse(readFileSync(`scripts/smoke/${file}.json`, "utf8"));
      for (const c of cases) {
        if (c.sleep) continue;
        expect(typeof c.tool).toBe("string");
        for (const re of [c.match, c.not]) if (re) expect(() => new RegExp(re)).not.toThrow();
        if (c.pending) expect(c.row).toMatch(/^F\d+\.\d+$/);
      }
    }
  });

  it.skipIf(process.platform !== "win32")("compares paths as Windows does and keeps the live world inside its addon", () => {
    const c = { match: "^$WORLD_FILE$" };
    expect(check(fill(c, "C:\\a\\Scratch\\", "Worlds/T.ent"), reply("c:/A/scratch/worlds/t.ent"), 1).problems).toEqual([]);
    for (const SMOKE_WORLD of ["../Other/Worlds/T.ent", "C:\\x\\T.ent"]) {
      expect(liveRefusal({ SMOKE_ADDON_DIR: "C:\\a", SMOKE_WORLD }), SMOKE_WORLD).toMatch(/inside SMOKE_ADDON_DIR/);
    }
  });

  it("asks again only while a failed reply says it is still building and time is left", () => {
    const c = { retry: "still building", ms: 100 };
    expect(again(c, ["no match"], "still building: core", 50)).toBe(true);
    expect(again(c, ["no match"], "still building: core", 100)).toBe(false);
    expect(again(c, ["no match"], "no hits", 50)).toBe(false);
    expect(again(c, [], "still building: core", 50)).toBe(false);
  });

  it("refuses replies about nothing, another addon, another rotation or edit mode", () => {
    const load = (file: string) => JSON.parse(readFileSync(`scripts/smoke/${file}.json`, "utf8"));
    const bad = (file: string, tool: string, args: RegExp, text: string) => {
      const found = load(file).filter((c: any) => c.tool === tool && !c.pending && c.match && args.test(JSON.stringify(c.args)));
      expect(found.length, tool).toBeGreaterThan(0);
      for (const c of found) expect(check(fill(c, "C:\\p\\Scratch", "Worlds/T.ent"), reply(text), 1).problems, text).not.toEqual([]);
    };
    bad("offline", "api_search", /CallLater/, 'No methods found matching "ScriptCallQueue.CallLater".');
    bad("offline", "component_search", /Rpl/, 'No components found matching query "RplComponent".');
    bad("offline", "asset_search", /"BTR70"/, 'No prefab assets found matching "BTR70". Index contains 0 files.');
    bad("offline", "addon_deps", /./, "addon_deps Other  C:/p/Other/addon.gproj");
    bad("live", "wb_entity_modify", /getWorldTransform/, "- **Rotation:** 90 0 0");
    bad("live", "wb_state", /./, "- **Mode:** edit\n- **Selected Entities:** PlayerStart");
  });
});
