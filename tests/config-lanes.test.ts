import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "./helpers/rm-tree.js";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.js";
import { logger } from "../src/utils/logger.js";

vi.mock("node:fs", async (orig) => {
  const actual = await orig<typeof import("node:fs")>();
  const at = (p: unknown) => (String(p).endsWith("enfusion-mcp.config.json") ? `${home.dir}/local-config.json` : p) as string;
  return {
    ...actual,
    existsSync: (p: string) => actual.existsSync(at(p)),
    readFileSync: (p: string, o?: BufferEncoding) => actual.readFileSync(at(p), o),
  };
});

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:os", async (orig) => {
  const actual = await orig<typeof import("node:os")>();
  const fs = await import("node:fs");
  home.dir = fs.mkdtempSync(`${actual.tmpdir()}/emcp-lanes-`);
  return { ...actual, homedir: () => home.dir };
});

const KEYS = ["ENFUSION_WORKBENCH_LANE", "ENFUSION_LANES_FILE", "ENFUSION_WORKBENCH_PORT", "ENFUSION_PROJECT_PATH", "ENFUSION_EXTRACTED_PATH", "ENFUSION_DEFAULT_MOD"] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);

let root = "";
let project = "";
const homeConfig = () => join(home.dir, ".enfusion-mcp", "config.json");

beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  root = mkdtempSync(join(home.dir, "case-"));
  project = join(root, "a", "b");
  mkdirSync(project, { recursive: true });
  process.env.ENFUSION_PROJECT_PATH = project;
});
afterEach(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(dirname(homeConfig()), { recursive: true, force: true });
  vi.restoreAllMocks();
});
afterAll(() => rmSync(home.dir, { recursive: true, force: true }));

function config(values: object): void {
  mkdirSync(dirname(homeConfig()), { recursive: true });
  writeFileSync(homeConfig(), JSON.stringify(values));
}
function lanesFile(content: unknown, name = "lanes.json"): string {
  const file = join(root, name);
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}
const entry = { exe: "X:\\lanes\\wb.exe", netApiPort: 5799, identity: "LaneId" };
const wbPort = (text: string, dir = join(root, "a")) => writeFileSync(join(dir, ".wb-port"), text);
const port = () => {
  const c = loadConfig();
  return [c.workbenchPort, c.workbenchPortSource];
};

describe("port precedence", () => {
  it("(a) ENFUSION_WORKBENCH_PORT beats the lane entry, config file and .wb-port; the exe stays the lane's", () => {
    config({ workbenchPort: 6001 });
    wbPort("6002");
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: entry });
    process.env.ENFUSION_WORKBENCH_PORT = "5776";
    expect(loadConfig()).toMatchObject({ workbenchPort: 5776, workbenchPortSource: "env", workbenchLaneExe: entry.exe, laneIdentity: "LaneId" });
  });

  it("(a) with no lane it beats the config file and .wb-port; with W1 it beats the W1 default", () => {
    config({ workbenchPort: 6001 });
    wbPort("6002");
    process.env.ENFUSION_WORKBENCH_PORT = "5776";
    expect(port()).toEqual([5776, "env"]);
    process.env.ENFUSION_WORKBENCH_LANE = "W1";
    expect(port()).toEqual([5776, "env"]);
  });

  it("(b) the lane entry beats the config file and .wb-port, also for W1 and for an invalid env port", () => {
    config({ workbenchPort: 6001 });
    wbPort("6002");
    process.env.ENFUSION_LANES_FILE = lanesFile({ W1: entry, W2: entry });
    process.env.ENFUSION_WORKBENCH_PORT = "70000";
    for (const lane of ["W1", "W2"]) {
      process.env.ENFUSION_WORKBENCH_LANE = lane;
      expect(port()).toEqual([5799, "lane"]);
    }
  });

  it("(c) W1 with no entry is 5775 above the config file and .wb-port, with the stock exe", () => {
    config({ workbenchPort: 6001, workbenchLaneExe: "ignored.exe" });
    wbPort("6002");
    process.env.ENFUSION_WORKBENCH_LANE = "W1";
    for (const file of [undefined, lanesFile({ W2: entry })]) {
      if (file) process.env.ENFUSION_LANES_FILE = file;
      const c = loadConfig();
      expect([c.workbenchPort, c.workbenchPortSource]).toEqual([5775, "lane-default"]);
      expect(c.workbenchLaneExe).toBeUndefined();
    }
  });

  it("(d) the config file beats .wb-port", () => {
    config({ workbenchPort: 6001 });
    wbPort("6002");
    expect(port()).toEqual([6001, "config"]);
  });

  it("(e) .wb-port in a parent of the project path beats the default, BOM and whitespace allowed", () => {
    wbPort("\uFEFF 6002 \r\n");
    const c = loadConfig();
    expect(c).toMatchObject({ workbenchPort: 6002, workbenchPortSource: "wb-port", wbPortFile: join(root, "a", ".wb-port") });
  });

  it("(f) nothing set gives 5775 and no lane", () => {
    const c = loadConfig();
    expect([c.workbenchPort, c.workbenchPortSource]).toEqual([5775, "default"]);
    expect(c.lane).toBeUndefined();
  });

  it("an invalid nearest .wb-port warns, naming the file, and ends the search at the default", () => {
    wbPort("6002", root);
    for (const text of ["59x", "0", "65536", ""]) {
      wbPort(text);
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      expect(port()).toEqual([5775, "default"]);
      expect(warn.mock.calls).toEqual([[expect.stringContaining(join(root, "a", ".wb-port"))]]);
      warn.mockRestore();
    }
  });
});

it.each<[unknown]>([[null], [7], [""]])("projectPath %j skips the .wb-port search without throwing", (projectPath) => {
  delete process.env.ENFUSION_PROJECT_PATH;
  config({ projectPath, extractedPath: root });
  wbPort("6002");
  vi.spyOn(process, "cwd").mockReturnValue(project);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  expect(port()).toEqual([5775, "default"]);
  expect(warn).not.toHaveBeenCalled();
});

describe("lane settings", () => {
  it("reads the variable trimmed and in any case", () => {
    process.env.ENFUSION_LANES_FILE = lanesFile({ W3: entry });
    process.env.ENFUSION_WORKBENCH_LANE = " w3 ";
    expect(loadConfig()).toMatchObject({ lane: "W3", workbenchPort: 5799 });
  });

  it("an absent or empty variable means no lane", () => {
    for (const value of [undefined, ""]) {
      if (value !== undefined) process.env.ENFUSION_WORKBENCH_LANE = value;
      expect(loadConfig().lane).toBeUndefined();
    }
  });

  it("W2 with ENFUSION_WORKBENCH_PORT and no entry is allowed", () => {
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_WORKBENCH_PORT = "5776";
    expect(port()).toEqual([5776, "env"]);
  });

  it("parses a lanes file with a UTF-8 BOM", () => {
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = lanesFile(`\uFEFF${JSON.stringify({ W2: entry })}`);
    expect(port()).toEqual([5799, "lane"]);
  });

  it.each([0xe9, 0xff])("byte %i inside an exe string is not valid UTF-8 and refuses", (byte) => {
    const file = join(root, "lanes.json");
    writeFileSync(file, Buffer.concat([Buffer.from('{"W2":{"exe":"X:\\\\wb'), Buffer.from([byte]), Buffer.from('.exe","netApiPort":5799}}')]));
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = file;
    expect(() => loadConfig()).toThrow(`ENFUSION_LANES_FILE "${file}": not valid UTF-8`);
  });

  it("keeps a non-ASCII UTF-8 exe exactly, with or without a BOM", () => {
    const exe = "X:\\caf\u00e9\\wb.exe";
    const json = JSON.stringify({ W2: { exe, netApiPort: 5799 } });
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    for (const text of [json, `\uFEFF${json}`]) {
      const file = join(root, "lanes.json");
      writeFileSync(file, Buffer.from(text, "utf-8"));
      process.env.ENFUSION_LANES_FILE = file;
      expect(loadConfig().workbenchLaneExe).toBe(exe);
    }
  });

  it("a lanes file with two leading BOMs refuses as invalid JSON", () => {
    const file = lanesFile(`\uFEFF\uFEFF${JSON.stringify({ W2: entry })}`);
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = file;
    expect(() => loadConfig()).toThrow(`ENFUSION_LANES_FILE "${file}": invalid JSON`);
  });

  it("with no lane, a named invalid lanes file is not read", () => {
    process.env.ENFUSION_LANES_FILE = lanesFile("{not json");
    expect(port()).toEqual([5775, "default"]);
    process.env.ENFUSION_WORKBENCH_PORT = "5776";
    expect(port()).toEqual([5776, "env"]);
  });
});

describe("strict ENFUSION_WORKBENCH_PORT with a lane", () => {
  const invalid = ["5775junk", "5775.9", "5775oops", " 57 75", "0x16AF", "70000", "0", "  "];

  it.each(invalid)("%j warns once, naming it, and the lane entry wins", (value) => {
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: entry });
    process.env.ENFUSION_WORKBENCH_PORT = value;
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    expect(port()).toEqual([5799, "lane"]);
    expect(warn.mock.calls).toEqual([[`ENFUSION_WORKBENCH_PORT "${value}" is not a port from 1 to 65535; ignored.`]]);
  });

  it.each(invalid)("%j with W3 and no entry refuses", (value) => {
    process.env.ENFUSION_WORKBENCH_LANE = "W3";
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: entry });
    process.env.ENFUSION_WORKBENCH_PORT = value;
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    expect(() => loadConfig()).toThrow("ENFUSION_WORKBENCH_LANE W3 has no port");
  });

  const warning = 'ENFUSION_WORKBENCH_PORT "" is not a port from 1 to 65535; ignored.';

  it("an empty variable warns once: W1 gets its default, W2 its entry, W3 refuses", () => {
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: entry });
    process.env.ENFUSION_WORKBENCH_PORT = "";
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    for (const [lane, expected] of [["W1", [5775, "lane-default"]], ["W2", [5799, "lane"]]] as const) {
      process.env.ENFUSION_WORKBENCH_LANE = lane;
      expect(port()).toEqual(expected);
      expect(warn.mock.calls).toEqual([[warning]]);
      warn.mockClear();
    }
    process.env.ENFUSION_WORKBENCH_LANE = "W3";
    expect(() => loadConfig()).toThrow(
      "ENFUSION_WORKBENCH_LANE W3 has no port: set ENFUSION_WORKBENCH_PORT or add W3 to the ENFUSION_LANES_FILE. Without a port the MCP would reach W1's Workbench on 5775."
    );
    expect(warn.mock.calls).toEqual([[warning]]);
  });

  it("an absent variable never warns; with no lane an empty one is ignored without a warning", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: entry });
    for (const lane of ["W1", "W2"]) {
      process.env.ENFUSION_WORKBENCH_LANE = lane;
      loadConfig();
    }
    delete process.env.ENFUSION_WORKBENCH_LANE;
    process.env.ENFUSION_WORKBENCH_PORT = "";
    expect(port()).toEqual([5775, "default"]);
    config({ workbenchPort: 6001 });
    expect(port()).toEqual([6001, "config"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("surrounding whitespace is allowed", () => {
    process.env.ENFUSION_WORKBENCH_LANE = "W3";
    process.env.ENFUSION_WORKBENCH_PORT = " 5776 ";
    expect(port()).toEqual([5776, "env"]);
  });

  it("with no lane the number prefix still counts, without a warning", () => {
    process.env.ENFUSION_WORKBENCH_PORT = "5776x";
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    expect(port()).toEqual([5776, "env"]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("lane identity and lanes file path", () => {
  it("keeps a string identity and allows none", () => {
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: entry });
    expect(loadConfig().laneIdentity).toBe("LaneId");
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: { exe: entry.exe, netApiPort: 5799 } });
    expect(loadConfig().laneIdentity).toBeUndefined();
  });

  it.each<[unknown]>([[""], [null], [7], [{}]])("identity %j refuses with file, lane, field and value", (identity) => {
    const file = lanesFile({ W2: { ...entry, identity } });
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = file;
    expect(() => loadConfig()).toThrow(`ENFUSION_LANES_FILE "${file}": W2 "identity" ${JSON.stringify(identity)} is not a non-empty string`);
  });

  it("a lanes file that exists but cannot be read as a file refuses, also with a valid env port", () => {
    const dir = join(root, "lanes-dir");
    mkdirSync(dir);
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = dir;
    const message = `ENFUSION_LANES_FILE "${dir}": cannot be read: EISDIR`;
    expect(() => loadConfig()).toThrow(message);
    process.env.ENFUSION_WORKBENCH_PORT = "5776";
    expect(() => loadConfig()).toThrow(message);
  });
});

describe("config files cannot set the lane", () => {
  const raw = (file: string, json: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, json);
  };

  it("ignores lane and lanesFile: no lane, the default port, the lanes file not read", () => {
    config({ lane: "W2", lanesFile: lanesFile("{not json") });
    const c = loadConfig();
    expect([c.lane, c.workbenchPort, c.workbenchPortSource]).toEqual([undefined, 5775, "default"]);
    process.env.ENFUSION_WORKBENCH_LANE = "W1";
    expect(port()).toEqual([5775, "lane-default"]);
  });

  it("a __proto__ key supplies no lane and no port", () => {
    raw(homeConfig(), '{"__proto__": {"lane": "W2", "workbenchPort": 6001}}');
    const c = loadConfig();
    expect([c.lane, c.workbenchPort, c.workbenchPortSource]).toEqual([undefined, 5775, "default"]);
  });

  it("a config file port equal to the default still beats .wb-port", () => {
    config({ workbenchPort: 5775 });
    wbPort("6002");
    expect(port()).toEqual([5775, "config"]);
  });

  it("loads a null __proto__ local file and a __proto__ home file as before lanes", () => {
    raw(join(home.dir, "local-config.json"), '{"__proto__": null}');
    raw(homeConfig(), '{"__proto__": {"defaultMod": "example"}}');
    expect(loadConfig().defaultMod).toBeUndefined();
    rmSync(join(home.dir, "local-config.json"));
  });
});

describe("refusals", () => {
  it.each(["W0", "W10", "lane2", "2", "  "])("lane %j", (value) => {
    process.env.ENFUSION_WORKBENCH_LANE = value;
    expect(() => loadConfig()).toThrow(`ENFUSION_WORKBENCH_LANE "${value}" is not W1 to W9.`);
  });

  it.each<[string, unknown, string]>([
    ["missing", undefined, "cannot be read"],
    ["not JSON", "{not json", "invalid JSON"],
    ["not an object", "null", "is not a JSON object keyed by lane name"],
    ["null entry", { W2: null }, 'W2 "exe" undefined is not a non-empty string'],
    ["empty exe", { W2: { ...entry, exe: "" } }, 'W2 "exe" "" is not a non-empty string'],
    ["numeric exe", { W2: { ...entry, exe: 1 } }, 'W2 "exe" 1 is not a non-empty string'],
    ["port 0", { W2: { ...entry, netApiPort: 0 } }, 'W2 "netApiPort" 0 is not an integer from 1 to 65535'],
    ["port 65536", { W2: { ...entry, netApiPort: 65536 } }, 'W2 "netApiPort" 65536 is not'],
    ["string port", { W2: { ...entry, netApiPort: "5776" } }, 'W2 "netApiPort" "5776" is not'],
    ["fraction port", { W2: { ...entry, netApiPort: 1.5 } }, 'W2 "netApiPort" 1.5 is not'],
  ])("lanes file: %s, even with ENFUSION_WORKBENCH_PORT set", (_name, content, why) => {
    const file = content === undefined ? join(root, "none.json") : lanesFile(content);
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    process.env.ENFUSION_LANES_FILE = file;
    process.env.ENFUSION_WORKBENCH_PORT = "5776";
    expect(() => loadConfig()).toThrow(`ENFUSION_LANES_FILE "${file}": `);
    expect(() => loadConfig()).toThrow(why);
  });

  it.each<[string, string, object, string]>([
    ["only a lower-case w1", "W1", { w1: entry }, 'key "w1" is not a lane name from W1 to W9'],
    ["a lower-case w1, another lane selected", "W2", { W2: entry, w1: entry }, 'key "w1" is not a lane name from W1 to W9'],
    ["a null W2 beside a valid W1", "W1", { W1: entry, W2: null }, 'W2 "exe" undefined is not a non-empty string'],
    ["W10 beside a valid W2", "W2", { W2: entry, W10: entry }, 'key "W10" is not a lane name from W1 to W9'],
    ["X beside a valid W2", "W2", { W2: entry, X: entry }, 'key "X" is not a lane name from W1 to W9'],
  ])("the whole lanes file is checked: %s", (_name, lane, content, why) => {
    const file = lanesFile(content);
    process.env.ENFUSION_WORKBENCH_LANE = lane;
    process.env.ENFUSION_LANES_FILE = file;
    expect(() => loadConfig()).toThrow(`ENFUSION_LANES_FILE "${file}": ${why}`);
  });

  it("several valid entries give the selected one; an empty object means no entries", () => {
    process.env.ENFUSION_LANES_FILE = lanesFile({ W1: entry, W2: { exe: "X:\\two.exe", netApiPort: 5800 }, W9: entry });
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    expect(loadConfig()).toMatchObject({ workbenchPort: 5800, workbenchPortSource: "lane", workbenchLaneExe: "X:\\two.exe" });
    process.env.ENFUSION_LANES_FILE = lanesFile({}, "empty.json");
    process.env.ENFUSION_WORKBENCH_LANE = "W1";
    expect(port()).toEqual([5775, "lane-default"]);
  });

  it("W2 to W9 without a port, with no lanes file or no key, whatever the config file and .wb-port say", () => {
    config({ workbenchPort: 6001 });
    wbPort("6002");
    const message = (lane: string) =>
      `ENFUSION_WORKBENCH_LANE ${lane} has no port: set ENFUSION_WORKBENCH_PORT or add ${lane} to the ENFUSION_LANES_FILE. Without a port the MCP would reach W1's Workbench on 5775.`;
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    expect(() => loadConfig()).toThrow(message("W2"));
    process.env.ENFUSION_WORKBENCH_LANE = "W9";
    process.env.ENFUSION_LANES_FILE = lanesFile({ W2: entry });
    expect(() => loadConfig()).toThrow(message("W9"));
  });
});

describe("workbenchLaneExes", () => {
  const all = { W9: { ...entry, exe: "X:\\nine.exe" }, W2: entry, W1: { ...entry, exe: "X:\\one.exe" } };

  it("lists every entry's exe in file order, not only the selected lane's, also for a lane with no entry", () => {
    process.env.ENFUSION_LANES_FILE = lanesFile(all);
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    expect(loadConfig().workbenchLaneExes).toEqual(["X:\\nine.exe", entry.exe, "X:\\one.exe"]);
    process.env.ENFUSION_WORKBENCH_LANE = "W3";
    process.env.ENFUSION_WORKBENCH_PORT = "5777";
    expect(loadConfig().workbenchLaneExes).toEqual(["X:\\nine.exe", entry.exe, "X:\\one.exe"]);
  });

  it("is unset with no lane or no lanes file, and a config file cannot set it", () => {
    config({ workbenchLaneExes: ["X:\\injected.exe"] });
    expect(loadConfig().workbenchLaneExes).toBeUndefined();
    process.env.ENFUSION_LANES_FILE = lanesFile(all);
    expect(loadConfig().workbenchLaneExes).toBeUndefined();
    delete process.env.ENFUSION_LANES_FILE;
    process.env.ENFUSION_WORKBENCH_LANE = "W1";
    expect(loadConfig().workbenchLaneExes).toBeUndefined();
  });
});

describe("lane exe file names", () => {
  const load = (exe: string) => {
    const file = lanesFile({ W2: entry, W3: { exe, netApiPort: 5800 } });
    process.env.ENFUSION_LANES_FILE = file;
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    return { file, run: () => loadConfig() };
  };

  it.each([" ExampleWorkbench.exe", "ExampleWorkbench.exe ", "-Lane.exe", "powersh*.exe", "caf\u00e9.exe", "Lane.EXE.bak", "Lane", ".Lane.exe", "+Lane.exe", "(Lane).exe"])("%j refuses with file, lane and name", (name) => {
    const { file, run } = load(`X:\\lanes\\${name}`);
    expect(run).toThrow(`ENFUSION_LANES_FILE "${file}": W3 "exe" file name ${JSON.stringify(name)} must start with an ASCII letter, digit or _, then use letters, digits, space and _ . ( ) + -, and end in .exe`);
  });

  it.each(["D:\\example\\Workbench Lanes\\W2\\ExampleWorkbench.exe", "D:\\example\\caf\u00e9 tools\\OtherWorkbench.exe", "Lane W4 (copy).exe"])("%j loads", (exe) => {
    expect(load(exe).run().workbenchLaneExes).toEqual([entry.exe, exe]);
  });
});

describe("repeated keys in the lanes file", () => {
  const e = JSON.stringify(entry);
  const load = (text: string) => {
    const file = lanesFile(text);
    process.env.ENFUSION_LANES_FILE = file;
    process.env.ENFUSION_WORKBENCH_LANE = "W2";
    return { file, run: () => loadConfig() };
  };

  it.each([
    ["null first, valid last", `{"W2":null,"W2":${e}}`, "W2"],
    ["valid first, null last", `{"W2":${e},"W2":null}`, "W2"],
    ["an escaped spelling", `{"W2":${e},"W\\u0032":${e}}`, "W2"],
    ["another lane than the selected one", `{"W1":${e},"W2":${e},\n "W1" : ${e}}`, "W1"],
    ["after values holding braces and quotes", `{"W1":{"exe":"a}\\"]{","netApiPort":1,"x":[{"y":[]}]},"W2":${e},"W1":${e}}`, "W1"],
  ])("refuses: %s", (_name, text, key) => {
    const { file, run } = load(text);
    expect(run).toThrow(`ENFUSION_LANES_FILE "${file}": key "${key}" appears more than once`);
  });

  it.each([
    ["a key repeated inside an entry", `{"W2":{"exe":"a.exe","exe":${JSON.stringify(entry.exe)},"netApiPort":5799}}`],
    ["a value that looks like a key", JSON.stringify({ W1: { ...entry, identity: '"W2":' }, W2: { ...entry, identity: "W2" } })],
  ])("loads: %s", (_name, text) => {
    expect(load(text).run().workbenchLaneExe).toBe(entry.exe);
  });

  it("reports invalid JSON before a repeated key", () => {
    const { file, run } = load(`{"W2":1,"W2":2`);
    expect(run).toThrow(`ENFUSION_LANES_FILE "${file}": invalid JSON`);
  });
});

describe("game path from the config file", () => {
  it("keeps a configured gamePath instead of guessing one next to workbenchPath", () => {
    vi.stubEnv("ENFUSION_WORKBENCH_PATH", undefined);
    vi.stubEnv("ENFUSION_GAME_PATH", undefined);
    try {
      const wb = join(root, "D", "steamapps", "common", "Arma Reforger Tools");
      mkdirSync(join(root, "D", "steamapps", "common", "Arma Reforger"), { recursive: true });
      const game = join(root, "E", "steamapps", "common", "Arma Reforger");
      config({ workbenchPath: wb, gamePath: game });
      expect(loadConfig().gamePath).toBe(game);
      config({ workbenchPath: wb });
      const guessed = loadConfig().gamePath;
      expect(guessed).toBe(join(root, "D", "steamapps", "common", "Arma Reforger"));
      config({});
      const stock = loadConfig().gamePath;
      config({ workbenchPath: wb, gamePath: stock });
      expect(loadConfig().gamePath).toBe(stock);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
