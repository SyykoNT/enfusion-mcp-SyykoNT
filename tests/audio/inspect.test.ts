import * as fs from "node:fs";
import * as cp from "node:child_process";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Config } from "../../src/config.js";
import { readAudioFile, serializeAudioFile } from "../../src/audio/model.js";
import { readerForLayers } from "../../src/audio/reader.js";
import { makeLayer, type Layer } from "../../src/pak/stack.js";
import * as stack from "../../src/pak/stack.js";
import { PakVirtualFS } from "../../src/pak/vfs.js";
import * as held from "../../src/utils/held-files.js";
import { AUDIO_ACTIONS, registerAudioInspect } from "../../src/tools/audio-inspect.js";
import { rmSync } from "../helpers/rm-tree.js";

vi.mock("node:fs", { spy: true });
vi.mock("node:child_process", { spy: true });
vi.mock("../../src/pak/stack.js", { spy: true });
vi.mock("../../src/utils/held-files.js", { spy: true });

const get = (name: string) => fs.readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const project = get("project.acp");
const weather = "Defs/Name.conf";
const sound = 'SoundClass {\n name "From Parent"\n}';
const amp = "AmplitudeClass {\n outerRange 25\n}";
const guid = "0000000000000003";
let root: string;
let addon: string;
let config: Config;
let client: Client;

function put(path: string, bytes: string | Buffer, dir = addon) {
  const full = join(dir, path);
  fs.mkdirSync(dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
}
function meta(path: string, id: string) {
  put(`${path}.meta`, `MetaFileClass {\n Name "{${id}}${path}"\n}`);
}

beforeEach(async () => {
  vi.clearAllMocks();
  root = fs.mkdtempSync(join(tmpdir(), "audio-fixture-"));
  const projectPath = join(root, "projects");
  addon = join(projectPath, "Example");
  config = { gamePath: join(root, "game"), projectPath } as Config;
  put("Example.gproj", 'GameProject {\n ID "Example"\n GUID "0000000000000010"\n}');
  put("Project.acp", project);
  put(weather, sound);
  put("Defs/Range.conf", amp);
  put("Defs/Level.sig", get("signal.sig"));
  put("Defs/Mix.afm", get("mixer.afm"));
  put("Defs/Vars.conf", get("variables.conf"));
  for (const [i, sample] of ["a", "b", "c"].entries()) {
    const path = `Samples/${sample}.wav`;
    put(path, "sample");
    meta(path, `000000000000000${i + 1}`);
  }
  const server = new McpServer({ name: "audio-test", version: "0" });
  registerAudioInspect(server, config);
  client = new Client({ name: "audio-client", version: "0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
});
afterEach(async () => {
  await client.close();
  rmSync(root, { recursive: true, force: true });
});

async function call(args: Record<string, unknown>) {
  const reply = await client.callTool({ name: "audio_inspect", arguments: { modName: "Example", ...args } }) as {
    isError?: boolean; content: { text: string }[];
  };
  return { error: reply.isError, text: reply.content[0].text };
}
async function inspect(action: string, path = "Project.acp", args: Record<string, unknown> = {}) {
  const reply = await call({ action, path, ...args });
  expect(reply.error, reply.text).toBe(false);
  return JSON.parse(reply.text);
}

it.each(AUDIO_ACTIONS.filter((a) => !["find", "prefab", "compare"].includes(a)))("matches the %s text fixture", async (action) => {
  const path = action === "signal" ? "Defs/Level.sig" : action === "mixer" ? "Defs/Mix.afm" : "Project.acp";
  const reply = await call({ action, path, node: action === "node" ? "1033" : undefined });
  expect(reply.error, reply.text).toBe(false);
  expect(reply.text).toMatchSnapshot();
});

it.each([
  ["Defs/Vars.conf", "variables"], [weather, "sound-parent"], ["Defs/Range.conf", "amplitude-parent"],
  ["Defs/Freq.conf", "frequency-parent"], ["Defs/Level.sig", "signal"], ["Defs/Mix.afm", "mixer"],
])("recognizes %s as %s", async (path, kind) => {
  put("Defs/Freq.conf", "FrequencyClass {\n}");
  expect((await inspect("summary", path)).summary.kind).toBe(kind);
  if (kind === "variables") expect((await inspect("variables", path)).variables).toEqual([expect.objectContaining({ name: "Speed" })]);
  if (kind === "signal" || kind === "mixer") {
    expect((await inspect("nodes", path)).nodes).toContainEqual(expect.objectContaining({ id: kind === "signal" ? "3" : "20" }));
  }
});

it("preserves framing with BOM, CRLF, final newline and generic connection heads", () => {
  const bytes = Buffer.from("\ufeff" + project.replace(/\n/g, "\r\n"));
  const model = readAudioFile(bytes, "File.acp");
  expect(model).toMatchObject({ bom: true, lineEnding: "\r\n", trailing: "\r\n" });
  expect(serializeAudioFile(model).equals(bytes)).toBe(true);
  expect(serializeAudioFile(readAudioFile(Buffer.from(project), "File.acp")).equals(Buffer.from(project))).toBe(true);
});

it("reads mixed newlines and reports them in summary", async () => {
  put("Mixed.acp", project.replace("\n", "\r\n"));
  expect((await inspect("summary", "Mixed.acp")).summary.lineEnding).toBe("mixed");
});

it.each(["../Outside.acp", "C:/Outside.acp", "/Outside.acp", "Defs\\Name.conf", "{0000000000000001}../Outside.acp"])(
  "refuses %s before stack lookup", async (path) => {
    expect(await call({ path })).toMatchObject({ error: true, text: expect.stringContaining("relative resource path") });
    expect(stack.buildStack).not.toHaveBeenCalled();
    expect(stack.pathOfGuid).not.toHaveBeenCalled();
  },
);

it("refuses an out-of-root addon folder before reading it", async () => {
  const outside = join(root, "unlisted");
  put("Unlisted.gproj", "GameProject {\n}", outside);
  vi.mocked(fs.readFileSync).mockClear();
  expect(await call({ path: "Project.acp", modName: undefined, projectPath: outside })).toMatchObject({ error: true, text: expect.stringContaining("outside") });
  expect(stack.buildStack).not.toHaveBeenCalled();
  expect(fs.readFileSync).not.toHaveBeenCalled();
});

it("accepts an explicit addon in a configured addonsDir entry", async () => {
  config.addonsDir = config.projectPath;
  config.projectPath = join(root, "other");
  expect((await inspect("summary", "Project.acp", { modName: undefined, projectPath: addon })).summary.kind).toBe("project");
});

function outsideLink(path: string, content: string) {
  const dir = join(root, "outside");
  put(path, content, dir);
  fs.symlinkSync(dir, join(addon, "Link"), process.platform === "win32" ? "junction" : "dir");
  vi.mocked(fs.readFileSync).mockClear();
  return fs.realpathSync.native(join(dir, path));
}
function expectNoOpen(sentinel: string) {
  expect(vi.mocked(fs.readFileSync).mock.calls.some(([file]) => {
    if (typeof file !== "string") return false;
    try { return fs.realpathSync.native(file) === sentinel; } catch { return false; }
  })).toBe(false);
}

const link = (id: string) => `      ConnectionClass connection {
       id ${id}
       port 65
      }`;
const fullProject = project.replace(link("2061").replace("port 65", "port 7"), `$&
${link("7188")}
${link("8211")}
${link("9222")}`)
  .replace('  BankLocalClass "4100" {\n   id 4100', `$&
   name "First bank"
   Volume -2`)
  .replace(" banks_local {\n", `$&  BankLocalClass "7188" {
   id 7188
   name "Second bank"
   Volume -5
   Samples {
    AudioBankSampleClass Sample {
     Filename "Samples/b.wav"
    }
   }
  }
`)
  .replace(" vars {", ` amplitudes {
  AmplitudeClass "8211" : "Defs/Range.conf" {
   id 8211
   name "Near"
   outerRange 11
  }
 }
 selectors {
  SelectorClass "9222" {
   id 9222
   name "Loop"
   parent "Defs/Pick.conf"
   ins {
    ConnectionsClass "con:1" {
     links {
${link("1033")}
     }
    }
   }
  }
 }
 vars {`);

it("reports full upstream facts through ins and conns, including a cycle", async () => {
  put("Full.acp", fullProject);
  put("Defs/Pick.conf", "SelectorClass {\n}");
  const result = await inspect("events", "Full.acp", { detail: "full" });
  expect(result.incomplete).toEqual([]);
  expect(result.events.find((entry: { name: string }) => entry.name === "Two Words")).toEqual({
    name: "Two Words", nodes: [{ id: "1033", origin: "inline" }],
    banks: [
      { id: "7188", name: "Second bank", volumeDb: "-5", sampleCount: 1, firstSamples: ["Samples/b.wav"] },
      { id: "4100", name: "First bank", volumeDb: "-2", sampleCount: 3,
        firstSamples: ["{0000000000000001}Samples/a.wav", "{0000000000000002}", "Samples/c.wav"] },
    ],
    amplitudes: [{ id: "8211", name: "Near", outerRange: "11", origin: "inline" }],
    signals: [{ id: "2061", name: "Level", reference: "Defs/Level.sig", path: "Defs/Level.sig" }],
    selectors: [{ id: "9222", name: "Loop", reference: "Defs/Pick.conf", path: "Defs/Pick.conf" }],
  });
});

it.each(["parent", "missing", "junction"])("reports the effective range from %s", async (source) => {
  const range = source === "junction" ? "Link/Range.conf" : source === "missing" ? "Defs/Missing.conf" : "Defs/Range.conf";
  put("Full.acp", fullProject.replace("   outerRange 11\n", "").replace("Defs/Range.conf", range));
  put("Defs/Pick.conf", "SelectorClass {\n}");
  const sentinel = source === "junction" ? outsideLink("Range.conf", amp) : undefined;
  const result = await inspect("events", "Full.acp", { detail: "full" });
  expect(result.events[0].amplitudes).toEqual([{ id: "8211", name: "Near",
    outerRange: source === "parent" ? "25" : "unknown", origin: source === "parent" ? range : "unknown" }]);
  if (source === "parent") expect(result.incomplete).toEqual([]);
  else expect(result.incomplete.join("\n")).toContain(range);
  if (sentinel) expectNoOpen(sentinel);
});

const soundPrefab = (filenames: string[], parent?: string, append = false) =>
  `Vehicle${parent ? ` : "${parent}"` : ""} {
 components {
  ExampleSoundComponent "{000000000000000A}" {
   Filenames${append ? " +" : ""} {
${filenames.map((file) => `    "${file}"`).join("\n")}
   }
  }
 }
}`;

it("appends child filenames and reports the first winner and later shadowed hit", async () => {
  put("Parent.et", soundPrefab(["Project.acp"]));
  put("Child.et", soundPrefab(["Second.acp"], "Parent.et", true));
  put("Second.acp", project);
  const { prefab } = await inspect("prefab", "Child.et");
  expect(prefab).toMatchObject({ verdict: "complete", ancestry: ["Parent.et", "Child.et"], incomplete: [] });
  expect(prefab.components[0]).toMatchObject({
    id: "{000000000000000A}", type: "ExampleSoundComponent",
    filenames: [{ path: "Project.acp", source: "Parent.et", append: false }, { path: "Second.acp", source: "Child.et", append: true }],
    events: expect.arrayContaining([{ name: "Two Words", verdict: "resolved", winner: { index: 0, path: "Project.acp" },
      shadowed: [{ index: 1, path: "Second.acp" }] }]),
  });
});

it("replaces the inherited list without +", async () => {
  put("Parent.et", soundPrefab(["Missing.acp"]));
  put("Child.et", soundPrefab(["Project.acp"], "Parent.et"));
  const { prefab } = await inspect("prefab", "Child.et");
  expect(prefab.verdict).toBe("complete");
  expect(prefab.components[0].filenames.map(({ path }: { path: string }) => path)).toEqual(["Project.acp"]);
});

it.each(["missing", "invalid project", "unknown event name"])("does not claim a winner after %s", async (cause) => {
  if (cause === "invalid project") put("First.acp", "OtherClass {\n}");
  if (cause === "unknown event name") put("First.acp", project.replace('name "Two Words"', "comment Unnamed"));
  put("Child.et", soundPrefab(["First.acp", "Project.acp"]));
  const { prefab } = await inspect("prefab", "Child.et");
  expect(prefab.verdict).toBe("incomplete");
  expect(prefab.incomplete.join("\n")).toContain("First.acp");
  expect(prefab.components[0].events.find(({ name }: { name: string }) => name === "Two Words")).toEqual({
    name: "Two Words", verdict: "incomplete", blockers: ["First.acp"],
  });
});

it("preserves a known winner before an unreadable project", async () => {
  put("Child.et", soundPrefab(["Project.acp", "Missing.acp"]));
  const { prefab } = await inspect("prefab", "Child.et");
  expect(prefab.verdict).toBe("incomplete");
  expect(prefab.components[0].events[0]).toMatchObject({ verdict: "resolved", winner: { path: "Project.acp" } });
});

it.each(["Missing.et", "../Parent.et", "Link/Parent.et", "Child.et"])("withholds all winners when ancestry breaks at %s", async (parent) => {
  let sentinel: string | undefined;
  if (parent.startsWith("Link/")) sentinel = outsideLink("Parent.et", soundPrefab(["Project.acp"]));
  if (parent.startsWith("../")) {
    put("Parent.et", soundPrefab(["Project.acp"]), dirname(addon));
    sentinel = fs.realpathSync.native(join(dirname(addon), "Parent.et"));
  }
  put("Child.et", soundPrefab(["Project.acp"], parent));
  const { prefab } = await inspect("prefab", "Child.et");
  expect(prefab).toMatchObject({ verdict: "incomplete", components: [] });
  expect(prefab.incomplete.join("\n")).toContain(parent);
  if (sentinel) expectNoOpen(sentinel);
});

it("does not call a component complete when its template is not read", async () => {
  put("Car.ct", 'SoundComponent {\n Filenames {\n  "Project.acp"\n }\n}');
  put("Car.et", 'Vehicle {\n components {\n  SoundComponent "{000000000000000A}" : "Car.ct" {\n  }\n }\n}');
  const { prefab } = await inspect("prefab", "Car.et");
  expect(prefab.verdict).toBe("incomplete");
  expect(prefab.incomplete.join("\n")).toContain("Car.ct");
});

it("states when a prefab has no sound component", async () => {
  put("Empty.et", "Vehicle {\n}");
  expect((await inspect("prefab", "Empty.et")).prefab).toMatchObject({
    verdict: "complete", components: [], message: "No sound component in the prefab ancestry",
  });
});

it("compares a project to itself with no changes", async () => {
  const empty = { added: [], removed: [], changed: [] };
  expect((await inspect("compare", "Project.acp", { other: "Project.acp" })).compare).toEqual({
    verdict: "complete", incomplete: [], events: empty, banks: empty, samples: empty,
  });
});

it("marks a comparison partial when an event name cannot be read", async () => {
  put("Other.acp", project.replace(weather, "Defs/Missing.conf"));
  const { compare } = await inspect("compare", "Project.acp", { other: "Other.acp" });
  expect(compare.verdict).toBe("incomplete");
  expect(compare.incomplete.join("\n")).toContain("Defs/Missing.conf");
  expect(compare.events.added).toEqual([]);
});

it("reports additions, removals and changes for events, banks and samples", async () => {
  put("Defs/Pick.conf", "SelectorClass {\n}");
  put("Full.acp", fullProject);
  put("Other.acp", fullProject.replace("Defs/Name.conf", "Defs/NewName.conf")
    .replaceAll("7188", "8196")
    .replace("Volume -2", "Volume -3").replace("outerRange 11", "outerRange 12")
    .replace('Filename "{0000000000000001}Samples/a.wav"', 'Filename "Samples/new.wav"'));
  put("Defs/NewName.conf", 'SoundClass {\n name "Other"\n}');
  const { compare } = await inspect("compare", "Full.acp", { other: "Other.acp" });
  expect(compare).toMatchObject({
    verdict: "complete",
    events: { added: [{ name: "Other" }], removed: [{ name: "From Parent" }],
      changed: [{ key: "Two Words", before: { amplitudes: [{ outerRange: "11" }] }, after: { amplitudes: [{ outerRange: "12" }] } }] },
    banks: { added: [{ id: "8196" }], removed: [{ id: "7188" }],
      changed: [{ key: "4100", before: { volumeDb: "-2" }, after: { volumeDb: "-3" } }] },
    samples: { added: [{ bankId: "8196" }], removed: [{ bankId: "7188" }],
      changed: [{ key: "4100:0", before: { filename: "{0000000000000001}Samples/a.wav" }, after: { filename: "Samples/new.wav" } }] },
  });
});

it("checks both compare paths before building the stack", async () => {
  expect(await call({ action: "compare", path: "Project.acp", other: "../Other.acp" })).toMatchObject({
    error: true, text: expect.stringContaining("relative resource path"),
  });
  expect(stack.buildStack).not.toHaveBeenCalled();
});

it("does not open an outside file through an already-present junction", async () => {
  const sentinel = outsideLink("Outside.acp", project.replace("Two Words", "OUTSIDE_SENTINEL"));
  const reply = await call({ path: "Link/Outside.acp" });
  expect(reply).toMatchObject({ error: true, text: expect.stringContaining("leaves its layer") });
  expect(reply.text).not.toContain("OUTSIDE_SENTINEL");
  expectNoOpen(sentinel);
});

it.each([
  ["Secret.conf", sound.replace("From Parent", "OUTSIDE_SENTINEL"), weather],
  ["Secret.sig", get("signal.sig").replace("Source", "OUTSIDE_SENTINEL"), "Defs/Level.sig"],
])("refuses a transitive GUID lookup through a junction to %s", async (leaf, content, replace) => {
  const path = `Link/${leaf}`;
  const row = Buffer.alloc(4 + path.length + 15);
  row.writeUInt32LE(path.length + 1);
  row.write(path, 4);
  row.writeBigUInt64LE(BigInt(`0x${guid}`), 4 + path.length + 7);
  put("resourceDatabase.rdb", row);
  const sentinel = outsideLink(leaf, content);
  put("Project.acp", project.replace(replace, `{${guid}}`));
  const result = await inspect("validate");
  expect(result.validate.verdict).toBe("incomplete");
  expect(result.incomplete.join("\n")).toContain("leaves its layer");
  expect(JSON.stringify(result)).not.toContain("OUTSIDE_SENTINEL");
  expect(stack.pathOfGuid).toHaveBeenCalled();
  expectNoOpen(sentinel);
});

it.each([
  [Buffer.from([0xc3, 0x28]), /invalid UTF-8/],
  ["OtherClass {\n}", /not an audio file/],
  ["AudioClass {\n sounds {", /line \d+/i],
])("refuses bad input with a diagnostic matching %s", async (bytes, message) => {
  put("Bad.acp", bytes);
  expect(await call({ path: "Bad.acp" })).toMatchObject({ error: true, text: expect.stringMatching(message) });
});

it("looks up by body id and explains a missing node", async () => {
  expect((await inspect("node", "Defs/Mix.afm", { node: "20" })).node).toMatchObject({ id: "20", type: "OBusClass" });
  expect(await call({ action: "node", path: "Project.acp", node: "123" })).toMatchObject({ error: true, text: "No node with id 123" });
});

it.each([
  [weather, "Defs/Absent.conf", "events"],
  ["Defs/Level.sig", "Defs/Absent.sig", "signal"],
  ["Defs/Vars.conf", "Defs/Absent.conf", "variables"],
])("reports a missing %s dependency as incomplete", async (from, to, view) => {
  put("Project.acp", project.replace(from, to));
  const result = await inspect("validate");
  expect(result.validate.verdict).toBe("incomplete");
  expect(result.incomplete.join("\n")).toContain(to);
  if (view === "events") expect((await inspect("events")).events).toContainEqual(expect.objectContaining({ name: "unknown" }));
});

it("reads the signal dependency even for an isolated node", async () => {
  put("Isolated.acp", `AudioClass {
 signals {
  SignalClass {
   id 2061
   res "Defs/Absent.sig"
  }
 }
}`);
  expect((await inspect("graph", "Isolated.acp")).graph.edges).toEqual([]);
  const result = await inspect("validate", "Isolated.acp");
  expect(result.validate.verdict).toBe("incomplete");
  expect(result.incomplete.join("\n")).toContain("Defs/Absent.sig: file not found");
});

it.each([
  ["valid", "3", "7", []],
  ["absent", "7", "3", ["Inputs:7", "Outputs:3"]],
  ["missing", undefined, undefined, ["Inputs:?", "Outputs:?"]],
] as const)("validates %s linked signal ports once per side and ignores unlinked declarations", async (_, input, output, links) => {
  const wired = project
    .replace('res "Defs/Level.sig"\n', 'res "Defs/Level.sig"\n   inputsport {\n    91\n   }\n   outputsport {\n    92\n   }\n')
    .replace("     port 3\n", input === undefined ? "" : `     port ${input}\n`)
    .replace("       port 7\n", output === undefined ? "" : `       port ${output}\n`)
    .replace(/ +ConnectionClass connection \{\n +id (?:2061|4100)\n(?: +port \d+\n)? +\}/g, "$&\n$&");
  put("Wired.acp", wired);
  const { graph } = await inspect("graph", "Wired.acp");
  expect(graph.edges.filter(({ kind }: { kind: string }) => kind === "signal-input")).toHaveLength(2);
  expect(graph.edges.filter(({ from }: { from?: string }) => from === "2061")).toHaveLength(2);
  const { validate } = await inspect("validate", "Wired.acp");
  expect(validate.findings.filter(({ rule }: { rule: string }) => rule === "V7"))
    .toEqual(links.map((link) => ({ rule: "V7", severity: "error", node: "2061", link })));
});

it("emits V1 to V11 with their specified severity and does not mistake info for an error", async () => {
  const broken = project
    .replace('SoundClass "1033"', 'SoundClass "1034"')
    .replace("outStatePort 20", "outStatePort 21")
    .replace("id 4100\n         port 65", "id 999\n         port 65")
    .replace('varName "Speed"', 'varName "Unknown"')
    .replace("port 3\n     conn", "port 13\n     conn")
    .replace(/\}\s*$/, ` groups {\n  GroupClass {\n   id 3\n   children {\n    505\n   }\n  }\n }
 acp_ins {\n  ACPInOut "Socket" {\n   id 5\n   piid 505\n  }\n }
 constants {\n  ConstantClass "1033" {\n   id 1033\n   path "Defs/Missing.conf"\n  }\n }\n}`);
  fs.unlinkSync(join(addon, "Samples/c.wav.meta"));
  put("Broken.acp", broken);
  const { validate } = await inspect("validate", "Broken.acp");
  expect(validate.verdict).toBe("errors");
  expect(validate.findings.filter(({ rule }: { rule: string }) => rule === "V7"))
    .toEqual([{ rule: "V7", severity: "error", node: "2061", link: "Inputs:13" }]);
  expect(Object.fromEntries(validate.findings.map(({ rule, severity }: { rule: string; severity: string }) => [rule, severity]))).toEqual({
    V1: "error", V2: "error", V3: "warning", V4: "info", V5: "error", V6: "error",
    V7: "error", V8: "warning", V9: "error", V10: "info", V11: "error",
  });
  put("Info.acp", 'AudioClass {\n acp_ins {\n  ACPInOut "Socket" {\n   id 1\n   piid 2\n  }\n }\n}');
  expect((await inspect("validate", "Info.acp")).validate).toEqual({
    verdict: "clean", findings: [{ rule: "V10", severity: "info", node: "1", link: "2" }],
  });
});

it("checks the GUID and path independently in references and reports the bare GUID form", async () => {
  put("Project.acp", project.replace("{0000000000000001}Samples/a.wav", "{0000000000000002}Samples/a.wav")
    .replace('"{0000000000000002}"', '"0000000000000002"'));
  const rows = (await inspect("references")).references;
  expect(rows).toContainEqual(expect.objectContaining({ value: "0000000000000002", form: "bare-guid", path: "Samples/b.wav" }));
  expect(rows).toContainEqual(expect.objectContaining({ mismatch: true, path: "Samples/a.wav", exists: true }));
  expect((await inspect("validate")).validate.findings).toContainEqual(expect.objectContaining({ rule: "V6" }));
});

it("finds the exact event in two defining files of a fake addon stack", async () => {
  put("Second.acp", project);
  put("Different.acp", project.replace("Two Words", "Two Words Extra"));
  const reply = await call({ action: "find", event: "Two Words" });
  expect(reply.error, reply.text).toBe(false);
  expect(reply.text).toMatchSnapshot();
  expect(JSON.parse(reply.text).matches).toEqual(["Project.acp", "Second.acp"]);
});

it("prefers a loose file to Workshop, then Workshop to vanilla", () => {
  function packed(kind: Layer["kind"]): Layer {
    return makeLayer({ dir: join(root, kind), id: kind, title: "", guid: "", source: kind }, 0);
  }
  const vanilla = packed("vanilla");
  const workshop = packed("workshop");
  const loose = makeLayer({ dir: addon, id: basename(addon), title: "", guid: "", source: "loose" }, 0);
  const pak = vi.mocked(stack.vfsOf);
  pak.mockImplementation((dir) => Object.assign(PakVirtualFS.forPaks([]), {
    fileSize: (path: string) => path === "Project.acp" ? 10 : -1,
    readFile: () => Buffer.from(basename(dir)),
  }));
  try {
    expect(readerForLayers([loose, workshop, vanilla]).read("Project.acp").bytes.toString()).toBe(fs.readFileSync(resolve(addon, "Project.acp"), "utf8"));
    expect(readerForLayers([workshop, vanilla]).read("Project.acp").bytes.toString()).toBe("workshop");
    expect(readerForLayers([vanilla]).read("Project.acp").bytes.toString()).toBe("vanilla");
    expect(readerForLayers([vanilla]).resolve("Directory.wav").file).toBeUndefined();
  } finally {
    pak.mockReset();
  }
});

it("uses no fs writer, held-file helper or child process during any action", async () => {
  put("Child.et", soundPrefab(["Project.acp"]));
  const spies = [fs.writeFileSync, fs.appendFileSync, fs.mkdirSync, fs.unlinkSync, fs.renameSync, fs.rmSync,
    fs.promises.writeFile, fs.promises.appendFile, fs.promises.mkdir, fs.promises.unlink, fs.promises.rename,
    held.hold, held.holdBelow, cp.execFile, cp.execFileSync, cp.spawn, cp.spawnSync];
  vi.clearAllMocks();
  for (const action of AUDIO_ACTIONS) {
    if (action === "find") expect((await call({ action, event: "Two Words" })).error).toBe(false);
    else await inspect(action, action === "prefab" ? "Child.et" : "Project.acp",
      { node: "1033", other: "Project.acp", detail: "full" });
  }
  for (const spy of spies) expect(spy, spy.name).not.toHaveBeenCalled();
});
