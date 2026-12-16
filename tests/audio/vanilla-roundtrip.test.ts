import { existsSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import { audioEdges, inspectAudio } from "../../src/audio/inspect.js";
import { audioNodes, block, readAudioFile, scalar, serializeAudioFile, type AudioFile } from "../../src/audio/model.js";
import { audioReader } from "../../src/audio/reader.js";
import { rdbOf } from "../../src/pak/stack.js";
import { registerAudioInspect } from "../../src/tools/audio-inspect.js";

const game = process.env.ENFUSION_AUDIO_TEST_GAME ?? "C:/Program Files (x86)/Steam/steamapps/common/Arma Reforger";
const dir = join(game, "addons", "data");
const installed = existsSync(join(dir, "data.pak"));

it.skipIf(!installed)("round trips the installed vanilla audio corpus and resolves resource spellings", () => {
  const reader = audioReader({ gamePath: game } as Config, {});
  const configs = reader.list(".conf").filter((path) =>
    /^Sounds\/_SharedData\/(?:Configs\/(?:Sound|Amplitude)\/|Variables\/GlobalVariables\.conf$)/i.test(path));
  const kinds = new Map<AudioFile["kind"], number>();
  const mismatches: string[] = [];
  for (const path of [...reader.list(".acp"), ...reader.list(".sig"), ...reader.list(".afm"), ...configs]) {
    const { bytes } = reader.read(path);
    const model = readAudioFile(bytes, path);
    kinds.set(model.kind, (kinds.get(model.kind) ?? 0) + 1);
    if (!serializeAudioFile(model).equals(bytes)) mismatches.push(path);
  }
  console.log(`Vanilla audio: ${[...kinds].map(([kind, count]) => `${kind}=${count}`).join(", ")}; mismatches=${mismatches.length}`);
  expect(mismatches).toEqual([]);
  for (const [kind, minimum] of [["project", 20], ["signal", 20], ["mixer", 2], ["variables", 1], ["amplitude-parent", 1]] as const) {
    expect(kinds.get(kind), kind).toBeGreaterThanOrEqual(minimum);
  }
  const projects = [...rdbOf(dir).values()].filter(({ path }) => /\.acp$/i.test(path));
  expect(projects.length).toBeGreaterThan(1);
  const [resource, other] = projects;
  const bytes = reader.read(resource.path).bytes;
  for (const ref of [`{${resource.guid}}${resource.path}`, `{${resource.guid}}`, resource.guid]) {
    expect(reader.read(ref).bytes.equals(bytes), ref).toBe(true);
  }
  const mismatch = reader.read(`{${other.guid}}${resource.path}`);
  expect(mismatch.bytes.equals(bytes)).toBe(true);
  expect(mismatch.note).toBe("GUID and path disagree");
}, 60_000);

it.skipIf(!installed)("ignores unlinked vanilla signal inputs that are absent from the signal", () => {
  const reader = audioReader({ gamePath: game } as Config, {});
  const path = "Sounds/Ammo/Flares/Ammo_Flares_ProjectileTravelling_Mortar_Deployed.acp";
  const { model } = reader.model(path);
  const id = "78861";
  const ports = ["1", "6", "7"];
  const entry = audioNodes(model).find((entry) => entry.id === id);
  expect(entry?.node.type).toBe("SignalClass");
  const node = entry!.node;
  expect(block(node, "inputsport")?.values).toEqual(expect.arrayContaining(ports));
  const signal = reader.model(scalar(node, "res")!);
  expect(signal.path).toBe("Sounds/_SharedData/Signals/Props/Props_Occlusion.sig");
  expect(signal.model.kind).toBe("signal");
  const inputs = audioNodes(signal.model).filter((part) => part.section === "Inputs").map((part) => part.id);
  const linked = audioEdges(model).filter((edge) => edge.kind === "signal-input" && edge.to === id).map((edge) => edge.in);
  expect(linked).toEqual(expect.arrayContaining(["23", "52"]));
  for (const port of ports) {
    expect(inputs).not.toContain(port);
    expect(linked).not.toContain(port);
  }
  expect(inspectAudio(model, reader).validate().findings.filter((row) => row.rule === "V7" && row.node === id)).toEqual([]);
});

async function inspect(args: Record<string, unknown>) {
  const server = new McpServer({ name: "vanilla-audio-test", version: "0" });
  const client = new Client({ name: "audio-test", version: "0" });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  registerAudioInspect(server, { gamePath: game } as Config);
  try {
    await server.connect(remote);
    await client.connect(local);
    const reply = await client.callTool({ name: "audio_inspect", arguments: args }) as {
      isError?: boolean; content: { text: string }[];
    };
    expect(reply.isError, reply.content[0].text).toBe(false);
    return JSON.parse(reply.content[0].text);
  } finally {
    await client.close();
    await server.close();
  }
}

it.skipIf(!installed)("finds the brake squeak on vanilla APC and Truck but not Cars", async () => {
  const result = await inspect({ action: "find", event: "SOUND_BRAKE_SQUEAK" });
  const names = (result.matches as string[]).map((path) => path.split("/").at(-1)).sort();
  expect(names).toEqual(["Vehicles_Crashes_APC.acp", "Vehicles_Crashes_Truck.acp"]);
  console.log(`Vanilla brake squeak: ${names.join(", ")}`);
}, 60_000);

it.skipIf(!installed)("appends UAZ452 base audio projects after the inherited projects", async () => {
  const path = "Prefabs/Vehicles/Wheeled/UAZ452/UAZ452_base.et";
  const parent = "Prefabs/Vehicles/Core/Wheeled_Base.et";
  const { prefab } = await inspect({ action: "prefab", path });
  const files = prefab.components.find((row: { type: string }) => row.type === "SCR_VehicleSoundComponent").filenames as
    { path: string; source: string; append: boolean }[];
  expect(prefab.verdict, JSON.stringify(prefab.incomplete)).toBe("complete");
  const names = files.map((file) => file.path.split("/").at(-1));
  expect(names).toEqual([
    "SupportStations_Vehicles.acp", "Vehicles_Wind_.acp", "Vehicles_Destruction_Fires.acp",
    "Vehicles_Destruction.acp", "Destruction_Multiphase_Vehicle.acp", "Vehicles_WaterInteractions.acp",
    "Vehicles_UAZ452_Engine.acp", "Vehicles_UAZ452_Animations.acp", "Vehicles_UAZ452_Horn.acp",
    "Vehicles_UAZ452_Rain.acp", "Vehicles_Crashes_Cars.acp",
  ]);
  expect(files.map(({ source, append }) => [source, append])).toEqual([
    ...Array.from({ length: 6 }, () => [parent, false]), ...Array.from({ length: 5 }, () => [path, true]),
  ]);
  console.log(`Vanilla UAZ452: ${files.filter((file) => !file.append).length} inherited, ${files.filter((file) => file.append).length} appended`);
}, 60_000);
