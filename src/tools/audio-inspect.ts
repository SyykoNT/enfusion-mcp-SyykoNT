import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { compareAudio, inspectAudio } from "../audio/inspect.js";
import { inspectAudioPrefab } from "../audio/prefab.js";
import { audioReader, audioReference, type AudioReader } from "../audio/reader.js";
import { actionArg } from "../utils/action-arg.js";

export const AUDIO_ACTIONS = [
  "summary", "events", "nodes", "node", "graph", "samples", "variables", "mixer", "signal", "references", "validate", "find", "prefab", "compare",
] as const;
const schema = {
  action: actionArg([...AUDIO_ACTIONS], "summary"),
  path: z.string().optional().describe("Resource path with / separators, {GUID}path, {GUID} or bare GUID"),
  modName: z.string().optional().describe("Addon name or GUID; no addon means vanilla only"),
  projectPath: z.string().optional().describe("Addon folder within a configured project or addons root"),
  node: z.string().optional().describe("Body id for action=node"),
  event: z.string().optional().describe("Exact event name for action=find"),
  detail: z.enum(["summary", "full"]).optional().describe("For events, full adds upstream banks, amplitudes, signals and selectors"),
  other: z.string().optional().describe("Second .acp path or resource GUID for action=compare"),
};

function findEvent(reader: AudioReader, event: string) {
  const matches: string[] = [];
  const incomplete = new Set(reader.unavailable);
  for (const path of reader.list(".acp")) {
    try {
      const { model } = reader.model(path);
      const inspect = inspectAudio(model, reader);
      if (inspect.events().some((row) => row.name === event && row.nodes.some((node) => node.origin !== "unknown"))) matches.push(path);
      for (const issue of inspect.incomplete) incomplete.add(issue);
    } catch (e) {
      incomplete.add(`${path}: ${(e as Error).message}`);
    }
  }
  return { event, matches, incomplete: [...incomplete] };
}

export function registerAudioInspect(server: McpServer, config: Config) {
  server.registerTool("audio_inspect", {
    description: "Read audio projects, signals, mixers and audio configs offline. Check wiring and references, or find an exact event across the stack. Does not start Workbench or write files. Default action: summary.",
    inputSchema: schema,
  }, (args) => {
    const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });
    try {
      const { action, path, node, event, other, detail } = args;
      if (action === "find") {
        if (!event) throw new Error("find needs an event name");
        if (path !== undefined) throw new Error("find searches the stack; omit path");
        return reply(JSON.stringify(findEvent(audioReader(config, args), event), null, 2));
      }
      if (!path) throw new Error(`${action} needs a resource path`);
      audioReference(path);
      if (action === "node" && !node) throw new Error("node needs a body id");
      if (action === "compare") {
        if (!other) throw new Error("compare needs a second resource path in other");
        audioReference(other);
      }
      const reader = audioReader(config, args);
      if (action === "prefab") return reply(JSON.stringify({ path, prefab: inspectAudioPrefab(reader, path) }, null, 2));
      const { path: resource, model, note } = reader.model(path);
      const { kind } = model;
      if (action === "compare") {
        const second = reader.model(other!);
        if (kind !== "project" || second.model.kind !== "project") throw new Error("compare needs two .acp projects");
        return reply(JSON.stringify({ path: resource, note, other: second.path, otherNote: second.note,
          compare: compareAudio(model, second.model, reader) }, null, 2));
      }
      const supported = {
        events: ["project"], samples: ["project"], variables: ["project", "variables"],
        nodes: ["project", "mixer", "signal"], node: ["project", "mixer", "signal"], graph: ["project", "mixer", "signal"],
        mixer: ["project", "mixer"], signal: ["project", "signal"],
      };
      if (action !== "summary" && action !== "references" && action !== "validate" && !supported[action].includes(kind)) {
        throw new Error(`${action} is not available for ${kind} files`);
      }
      const inspector = inspectAudio(model, reader);
      const result = action === "node" ? inspector.node(node!)
        : action === "events" && detail === "full" ? inspector.fullEvents() : inspector[action]();
      return reply(JSON.stringify({ path: resource, note, [action]: result, incomplete: [...inspector.incomplete] }, null, 2));
    } catch (e) {
      return reply((e as Error).message, true);
    }
  });
}
