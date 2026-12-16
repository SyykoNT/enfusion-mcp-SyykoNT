import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyProfile, fullyQualified, loadProfiles } from "../../src/http/profiles.js";
import { loadConfig } from "../../src/config.js";
import { tempDir } from "./helpers.js";

beforeEach(() => {
  for (const k of Object.keys(process.env).filter((k) => k.startsWith("ENFUSION_"))) vi.stubEnv(k, undefined);
  vi.stubEnv("USERPROFILE", tempDir());
  vi.stubEnv("HOME", process.env.USERPROFILE);
});
afterEach(() => vi.unstubAllEnvs());

const write = (content: string | Buffer, name = "profiles.json") => {
  const file = join(tempDir(), name);
  writeFileSync(file, content);
  return file;
};
const json = (value: unknown) => write(JSON.stringify(value));
const lanes = (value: unknown) => vi.stubEnv("ENFUSION_LANES_FILE", write(JSON.stringify(value), "lanes.json"));
const abs = join(tempDir(), "addons");

it.runIf(process.platform === "win32").each([true, false])("a profile selects its lane logs independently of the host (configured: %s)", configured => {
  const entry = (lane: string, enabled: boolean) => {
    const logsDir = tempDir();
    writeFileSync(join(logsDir, ".emcp-lane"), `${lane} logsDir`);
    return { exe: `${lane}.exe`, netApiPort: 5776, ...(enabled && { logsDir }) };
  };
  const W2 = entry("W2", true), W3 = entry("W3", configured);
  lanes({ W2, W3 });
  vi.stubEnv("ENFUSION_WORKBENCH_LANE", "W2");
  const host = loadConfig();
  expect(host.laneLogs?.root).toBe(W2.logsDir);
  const profile = loadProfiles(json({ three: { lane: "W3" } }))!.get("three")!;
  expect(applyProfile(host, profile).laneLogs?.root).toBe(W3.logsDir);
  if (configured) expect(() => loadProfiles(json({ three: { lane: "W3", projectPath: W3.logsDir } }))).toThrow("logsDir overlaps");
});

function refusal(file: string): string {
  let message = "";
  try {
    loadProfiles(file);
  } catch (e) {
    message = (e as Error).message;
  }
  const head = `ENFUSION_PROFILES_FILE "${file}": `;
  expect(message.slice(0, head.length)).toBe(head);
  expect(message).not.toMatch(/[\r\n]/);
  return message.slice(head.length);
}

describe("profiles file refusals", () => {
  it("cannot be read", () => {
    expect(refusal(join(tempDir(), "none.json"))).toMatch(/^cannot be read: /);
    expect(refusal(tempDir())).toMatch(/^cannot be read: /);
  });

  it("is not valid UTF-8", () => {
    const bytes = Buffer.from('{"a":{"lane":"W1","defaultMod":"M?"}}');
    bytes[bytes.indexOf("?")] = 0xff;
    expect(refusal(write(bytes))).toBe("not valid UTF-8");
  });

  it("is not JSON, said in one line", () => {
    expect(refusal(write('{\n"a":\nnope}\n'))).toMatch(/^invalid JSON: Unexpected token /);
  });

  it.each(['[{"lane":"W1"}]', "null", '"a"', "7"])("is %s, not an object", (text) => {
    expect(refusal(write(text))).toBe("is not a JSON object keyed by profile name");
  });

  it.each([
    ['{"a":{"lane":"W1"},"a":{"lane":"W1"}}', "a"],
    ['{"a":{"lane":"W1","lane":"W1"}}', "lane"],
    ['{"a":{"lane":"W1"},"b":{"lane":"W1","writeRoots":[],"writeRoots":[]}}', "writeRoots"],
    ['{"a":{"lane":"W1","defaultMod":"x","default\\u004dod":"y"}}', "defaultMod"],
  ])("holds a key twice: %s", (text, key) => {
    expect(refusal(write(text))).toBe(`key "${key}" appears more than once`);
  });

  it("has no profiles", () => {
    expect(refusal(json({}))).toBe("has no profiles");
  });

  it.each(["", "A", "aB", "-a", "_a", "a.b", "a b", "a/b", "a".repeat(33)])("has the profile name %j", (name) => {
    expect(refusal(json({ [name]: { lane: "W1" } }))).toMatch(/^profile name .* must be 1 to 32 of /);
  });

  it("takes every character a name may hold, up to 32", () => {
    const names = ["a", "0", "a-b_9", "a".repeat(32)];
    expect([...loadProfiles(json(Object.fromEntries(names.map((n) => [n, { lane: "W1" }]))))!.keys()].sort()).toEqual([...names].sort());
  });

  it.each([[[]], ["W1"], [null], [1]])("has the profile %j, not an object", (value) => {
    expect(refusal(json({ a: value }))).toBe('profile "a" is not an object');
  });

  it.each(["port", "Lane", "profile", "gamePath", "constructor", "__proto__"])("has the unknown key %s", (key) => {
    expect(refusal(write(`{"a":{"lane":"W1","${key}":"x"}}`))).toBe(`profile "a" has the unknown key "${key}"`);
  });

  it("lacks a lane", () => {
    expect(refusal(json({ a: { defaultMod: "M" } }))).toBe('profile "a" has no "lane"');
  });

  it.each<[string, unknown]>([
    ["lane", "w1"], ["lane", "W0"], ["lane", "W10"], ["lane", "W1 "], ["lane", 1], ["lane", ["W1"]],
    ["projectPath", ""], ["projectPath", "relative/addons"], ["projectPath", 5], ["projectPath", [abs]],
    ["defaultMod", ""], ["defaultMod", 1],
    ["protectedAddons", "x"], ["protectedAddons", [""]], ["protectedAddons", ["x", 1]], ["protectedAddons", { x: "x" }],
    ["writeRoots", abs], ["writeRoots", [""]], ["writeRoots", [1]], ["writeRoots", ["relative"]], ["writeRoots", [abs, "relative"]],
    ["scriptAuth", "yes"], ["scriptAuth", "ALL"], ["scriptAuth", true],
    ["coalitionTools", "true"], ["coalitionTools", 1],
  ])('has "%s": %j', (key, value) => {
    expect(refusal(json({ a: { lane: "W1", [key]: value } }))).toMatch(new RegExp(`^profile "a" "${key}" must be `));
  });
});

describe("folders must be fully qualified", () => {
  const forms = ["/x", "\\x", "C:x", "\\\\server\\share\\x", "\\\\?\\C:\\x", "\\\\.\\C:\\x"];

  it.each(forms)("on Windows %s is not", (form) => {
    expect(fullyQualified(form, "win32")).toBe(false);
  });

  it("a drive letter path is, on Windows, and a posix absolute path elsewhere", () => {
    for (const form of ["C:\\x", "c:/x", "D:\\"]) expect(fullyQualified(form, "win32")).toBe(true);
    expect(fullyQualified("x", "win32")).toBe(false);
    expect(fullyQualified("/x", "linux")).toBe(true);
    for (const form of ["x", "\\x", "C:\\x"]) expect(fullyQualified(form, "linux")).toBe(false);
  });

  describe.runIf(process.platform === "win32")("in a profiles file", () => {
    it.each(forms)("projectPath %s refuses the start", (form) => {
      expect(refusal(json({ a: { lane: "W1", projectPath: form } }))).toMatch(/^profile "a" "projectPath" must be /);
    });

    it.each(forms)("a writeRoots entry %s refuses the start", (form) => {
      expect(refusal(json({ a: { lane: "W1", writeRoots: [abs, form] } }))).toMatch(/^profile "a" "writeRoots" must be /);
    });
  });
});

describe("profile lanes", () => {
  const one = (lane: string) => loadProfiles(json({ p: { lane } }))!.get("p")!.settings;

  it("W1 with no lanes file or no entry is 5775 and the stock exe", () => {
    expect(one("W1")).toMatchObject({ lane: "W1", workbenchPort: 5775, workbenchPortSource: "lane-default" });
    expect(one("W1").workbenchLaneExe).toBeUndefined();
    lanes({ W2: { exe: "two.exe", netApiPort: 5801 } });
    expect(one("W1")).toMatchObject({ workbenchPort: 5775, workbenchPortSource: "lane-default", workbenchLaneExes: ["two.exe"] });
  });

  it("takes the lanes file entry, W1 included, and never ENFUSION_WORKBENCH_PORT", () => {
    vi.stubEnv("ENFUSION_WORKBENCH_PORT", "6000");
    lanes({ W1: { exe: "one.exe", netApiPort: 5800 }, W2: { exe: "two.exe", netApiPort: 5801, identity: "Two" } });
    expect(one("W1")).toMatchObject({ workbenchPort: 5800, workbenchPortSource: "lane", workbenchLaneExe: "one.exe" });
    expect(one("W2")).toMatchObject({ workbenchPort: 5801, workbenchLaneExe: "two.exe", laneIdentity: "Two", workbenchLaneExes: ["one.exe", "two.exe"] });
  });

  it("refuses a lane with no port, naming the profile and the lane", () => {
    const file = json({ p: { lane: "W2" } });
    const why = 'profile "p": lane W2 has no port: add W2 to the ENFUSION_LANES_FILE';
    expect(refusal(file)).toBe(why);
    lanes({ W3: { exe: "three.exe", netApiPort: 5802 } });
    expect(refusal(file)).toBe(why);
  });

  it("refuses a bad lanes file, naming the profile and the lane", () => {
    lanes({ W2: { exe: "two.exe", netApiPort: 0 } });
    expect(refusal(json({ p: { lane: "W2" } }))).toMatch(/^profile "p": lane W2: ENFUSION_LANES_FILE .*"netApiPort" 0 /);
  });
});

describe("loading and applying", () => {
  it("loads a two-profile file with every key", () => {
    lanes({ W2: { exe: "two.exe", netApiPort: 5801 } });
    const every = { lane: "W2", projectPath: abs, defaultMod: "M", protectedAddons: ["P"], writeRoots: [abs], scriptAuth: "off", coalitionTools: true };
    const profiles = loadProfiles(write("﻿" + JSON.stringify({ a: every, b: { lane: "W1", protectedAddons: [], writeRoots: [] } })))!;
    expect([...profiles.keys()]).toEqual(["a", "b"]);
    const { lane, ...rest } = every;
    expect(profiles.get("a")!.settings).toMatchObject({ lane, ...rest, workbenchPort: 5801 });
  });

  it("without a file means no profiles", () => {
    expect(loadProfiles()).toBeUndefined();
    vi.stubEnv("ENFUSION_PROFILES_FILE", "");
    expect(loadProfiles()).toBeUndefined();
  });

  it("reads the file ENFUSION_PROFILES_FILE names", () => {
    vi.stubEnv("ENFUSION_PROFILES_FILE", json({ a: { lane: "W1" } }));
    expect([...loadProfiles()!.keys()]).toEqual(["a"]);
  });

  it("profile values win over the host env, other keys keep the host value, and the host config is not changed", () => {
    vi.stubEnv("ENFUSION_WORKBENCH_PORT", "6000");
    vi.stubEnv("ENFUSION_DEFAULT_MOD", "HostMod");
    vi.stubEnv("ENFUSION_PROTECTED_ADDONS", "HostProtected");
    vi.stubEnv("ENFUSION_SCRIPT_AUTH", "all");
    vi.stubEnv("ENFUSION_PROJECT_PATH", abs);
    lanes({ W2: { exe: "two.exe", netApiPort: 5801, identity: "Two" } });
    const profiles = loadProfiles(json({ a: { lane: "W2", defaultMod: "ProfileMod", protectedAddons: ["ProfileProtected"] } }))!;
    const host = loadConfig();
    const config = applyProfile(host, profiles.get("a")!);
    expect(config).toMatchObject({
      profile: "a", defaultMod: "ProfileMod", protectedAddons: ["ProfileProtected"],
      lane: "W2", workbenchPort: 5801, workbenchPortSource: "lane", workbenchLaneExe: "two.exe", workbenchLaneExes: ["two.exe"], laneIdentity: "Two",
      scriptAuth: "all", projectPath: abs, gamePath: host.gamePath,
    });
    expect(config.writeRoots).toBeUndefined();
    expect(host).toMatchObject({ defaultMod: "HostMod", workbenchPort: 6000 });
    expect(host.profile).toBeUndefined();
    config.protectedAddons!.push("more");
    expect(applyProfile(host, profiles.get("a")!).protectedAddons).toEqual(["ProfileProtected"]);
  });

  it("a config file cannot set profile or writeRoots", () => {
    const dir = join(process.env.USERPROFILE!, ".enfusion-mcp");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ profile: "x", writeRoots: [abs], defaultMod: "FromFile" }));
    const config = loadConfig();
    expect(config.defaultMod).toBe("FromFile");
    expect(config.profile).toBeUndefined();
    expect(config.writeRoots).toBeUndefined();
  });
});
