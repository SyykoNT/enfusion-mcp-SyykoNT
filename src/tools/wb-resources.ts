import { existsSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { buildWorldEnt } from "../templates/scenario.js";
import { actionArg } from "../utils/action-arg.js";
import { resolveWriteAddon } from "../utils/game-paths.js";
import { ancestorGproj, assertWritable, validateProjectPath } from "../utils/safe-path.js";
import { isProjectPath, isWorldPath, laneGate, type WorkbenchClient } from "../workbench/client.js";
import { formatConnectionStatus, ensureMode } from "../workbench/status.js";
import { isLiftedLane } from "../utils/lane-acting.js";

type Reply = { content: { type: "text"; text: string }[]; isError?: boolean };
const reply = (text: string, isError = false): Reply => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) });

type Registered = { error: string; kind: "refused" | "mode" | "failed" } | { message: string; meta: string; guid?: string };

const imageExtensions = [".png", ".tga", ".tif", ".tiff", ".dds"];

export function metaPathFor(path: string): string {
  const ext = extname(path);
  return imageExtensions.includes(ext.toLowerCase()) ? `${path.slice(0, -ext.length)}.edds.meta` : `${path}.meta`;
}

function registerGuard(config: Config, path: string, meta: string, addonDir?: string): string {
  const gproj = addonDir === undefined ? ancestorGproj(dirname(path)) : undefined;
  if (addonDir === undefined && !gproj) return "the file is in no addon (no .gproj in its folder or above)";
  const target = resolveWriteAddon(config, { projectPath: addonDir ?? dirname(gproj!) });
  if ("error" in target) return target.error;
  try {
    assertWritable(config, target.dir, path, meta, ...(meta.endsWith(".edds.meta") ? [meta.slice(0, -".meta".length)] : []));
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return "";
}

export async function registerResource(client: WorkbenchClient, config: Config, path: string, buildRuntime?: boolean, addonDir?: string): Promise<Registered> {
  const meta = metaPathFor(path);
  let why = !isAbsolute(path) ? "the path is not absolute" : !existsSync(path) ? "the file does not exist" : "";
  if (!why) {
    const existing = existsSync(meta) ? meta : meta !== `${path}.meta` && existsSync(`${path}.meta`) ? `${path}.meta` : undefined;
    if (existing) why = meta === `${path}.meta` ? "the file already has a .meta, it may be registered already" :
      `the file already has a .meta (${existing}); another source may own it`;
  }
  if (!why) why = registerGuard(config, path, meta, addonDir);
  if (why) return { kind: "refused", error: `Refused before Workbench was called: ${why}. Register only a new file, by its absolute path.` };

  const modeErr = await ensureMode(client, "edit", "register resource", true);
  if (modeErr) return { kind: "mode", error: modeErr };

  const params: Record<string, unknown> = { action: "register", path };
  if (buildRuntime !== undefined) params.buildRuntime = buildRuntime;
  const result = await client.call<Record<string, unknown>>("EMCP_WB_Resources", params);
  const message = String(result.message ?? "");

  if (/^RegisterResourceFile returned false/.test(message)) return { kind: "failed", error: message };

  if (!existsSync(meta)) {
    return { kind: "failed", error: `Workbench answered ok${message ? ` (${message})` : ""}, but ${meta} does not exist on disk.` };
  }
  const guid = /^\s*Name\s+"(\{[0-9A-Fa-f]{16}\})/m.exec(readFileSync(meta, "utf-8"))?.[1];
  return { message, meta, guid };
}

const PARENT_RE = /^\{[0-9A-Fa-f]{16}\}[^"\\\x00-\x1f]+\.ent$/i;

async function createWorld(
  client: WorkbenchClient,
  config: Config,
  { projectPath, modName, path, parent, buildRuntime }: { projectPath?: string; modName?: string; path: string; parent?: string; buildRuntime?: boolean }
): Promise<Reply> {
  const refuse = (why: string) => reply(`**World not created**\n\nRefused before anything was written: ${why}`, true);

  if (!parent || !PARENT_RE.test(parent)) {
    return refuse("parent must be the parent world as {GUID}path.ent (16 hex digits in braces, then the addon-relative .ent path). Take it from asset_search or game_read, never type it from memory.");
  }
  const target = resolveWriteAddon(config, { projectPath, modName });
  if ("error" in target) return refuse(target.error);

  if (isAbsolute(path) || /^[A-Za-z]:/.test(path) || /^[/\\]/.test(path)) return refuse("path must be addon-relative (for example Worlds/MyWorld.ent), not absolute.");
  if (!/\.ent$/i.test(path)) return refuse("path must end in .ent.");
  let ent: string;
  try {
    ent = validateProjectPath(target.dir, path);
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }
  const name = basename(ent).replace(/\.ent$/i, "");
  if (!name) return refuse("path needs a world name before .ent.");

  const entDir = dirname(ent);
  const layersDir = join(entDir, `${name}_Layers`);
  const layer = join(layersDir, "default.layer");
  const meta = `${ent}.meta`;
  const beside = join(entDir, `${name}_default.layer`);
  const existing = [ent, layer, meta, beside].filter((f) => existsSync(f));
  if (existing.length) return refuse(`already exists: ${existing.join(", ")}. Nothing is overwritten; pick another name.`);

  try {
    assertWritable(config, target.dir, ent, layer, layersDir);
  } catch (e) {
    return refuse(e instanceof Error ? e.message : String(e));
  }

  const created: string[] = [];
  const made: string[] = [];
  for (let d = layersDir; !existsSync(d); d = dirname(d)) made.push(d);
  try {
    mkdirSync(layersDir, { recursive: true });
    writeFileSync(ent, buildWorldEnt(parent), { encoding: "utf-8", flag: "wx" });
    created.push(ent);
    writeFileSync(layer, "", { encoding: "utf-8", flag: "wx" });
    created.push(layer);
  } catch (e) {
    for (const f of created) try { unlinkSync(f); } catch {}
    for (const d of made) {
      try { rmdirSync(d); } catch { break; }
    }
    return reply(`**World not created**\n\nWriting failed, so what this call wrote was removed: ${e instanceof Error ? e.message : String(e)}`, true);
  }

  const shown = relative(target.dir, ent).replace(/\\/g, "/");
  const files = created.map((f) => `- ${f}`);
  const notRegistered = (why: string) =>
    reply(
      `**World files written, not registered: ${shown}**\n\nWritten (kept on disk):\n${files.join("\n")}\n\n${why}\n\n` +
        `The world is not registered yet. Once Workbench runs on this project, call wb_resources register with path ${ent}, then open it with wb_open_resource. ` +
        `Do not call createWorld again: it refuses a name that exists.${formatConnectionStatus(client)}`,
      true
    );

  let registered: Registered;
  try {
    registered = await registerResource(client, config, ent, buildRuntime, target.dir);
  } catch (e) {
    return notRegistered(`Workbench did not register it: ${e instanceof Error ? e.message : String(e)}`);
  }
  if ("error" in registered) return notRegistered(`Workbench did not register it: ${registered.error}`);

  return reply(
    `**World created and registered: ${shown}**\n\nWritten:\n${[...files, `- ${registered.meta} (written by Workbench)`].join("\n")}\n\n` +
      `GUID: ${registered.guid ?? "not found in its Name line"}\nParent: ${parent}\n\n` +
        `Open it with wb_open_resource, path ${shown}.${formatConnectionStatus(client)}`
  );
}

export function registerWbResources(server: McpServer, client: WorkbenchClient, config: Config): void {
  server.registerTool(
    "wb_resources",
    {
      description:
        "Default action: getInfo. Manage Workbench resources. Register new resources, rebuild resource databases, get resource info, open a resource in its editor, or create a new sub-scene world. " +
        "To SEARCH for resources by name, use asset_search (searches base game data and .pak archives offline); this tool cannot list or browse. " +
        "open of a world (.ent) or a project (.gproj) is refused when the World Editor title shows unsaved changes or a layer made with wb_layers is not saved yet, because Workbench then asks \"Loading world\" and that dialog blocks every MCP call (local Workbench on Windows only; it opens with a warning when it cannot check). Run wb_save first, or let the user discard the changes in Workbench. " +
        "Register only new files: register needs the absolute path of a file that exists on disk and has no .meta yet, and is refused before Workbench is called otherwise (an already registered or missing file can open a dialog or hang Workbench). " +
        "register and rebuild work in edit mode or with only the project open (no world needed), and are refused in play mode. " +
        "register reports the .meta file Workbench wrote next to the file and its GUID, and is an error when Workbench answers ok but no .meta exists on disk. " +
        "getInfo is an error when Workbench reports a failure (for example resource not found). " +
        "createWorld writes a new sub-scene world into the addon named by projectPath or modName (never a default; protected addons, game, Tools and Workshop folders are refused): path is the new addon-relative .ent, parent is the parent world as {GUID}path.ent, taken from asset_search or game_read and never typed from memory. " +
        "It writes <Name>.ent and an empty <Name>_Layers/default.layer, the layout Workbench 1.9 opens without the \"file data structure is obsolete\" prompt, creating each file new and overwriting nothing: it refuses before writing anything when the .ent, the .layer, the .meta or a <Name>_default.layer beside the .ent already exists. " +
        "Then it registers the .ent and replies with every file written, the .meta and the GUID, or says the files are kept but the world is not registered yet (an error) when Workbench is not running on the project or refuses; then run register with the absolute .ent path once Workbench is up. Open the world with wb_open_resource.",
      inputSchema: {
        action: actionArg(["register", "rebuild", "getInfo", "open", "createWorld"], "getInfo")
          .describe(
            "Action: register (add resource to DB), rebuild (regenerate resource DB), getInfo (resource metadata), open (open in editor), createWorld (write and register a new sub-scene world)"
          ),
        path: z
          .string()
          .describe("Exact resource path. Required for all actions. register needs an absolute file path. createWorld needs the new world's addon-relative .ent path, for example Worlds/MyWorld.ent."),
        buildRuntime: z
          .boolean()
          .optional()
          .describe("Build runtime data during register/rebuild (slower but ensures assets are ready)"),
        projectPath: z.string().optional().describe("createWorld: absolute path of the addon root to write into (the folder with the .gproj). Pass this or modName."),
        modName: z.string().optional().describe("createWorld: addon folder name under the projects folder or ENFUSION_ADDONS_DIR. Pass this or projectPath."),
        parent: z.string().optional().describe("createWorld, required: the parent world as {GUID}path.ent (for example from asset_search or game_read; never typed from memory)."),
      },
    },
    async ({ action, path, buildRuntime, projectPath, modName, parent }) => {
      if (action === "open" && isProjectPath(path) && isLiftedLane(config)) {
        return reply(`Refused: ${path} is a project file, which wb_resources open does not open on this lane. Nothing was sent to Workbench. To work on that project, start Workbench on it with wb_launch (gprojPath).`, true);
      }
      const held = action === "open" ? await laneGate(client) : undefined;
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      let warn = "";
      try {
        if (action === "createWorld") return await createWorld(client, config, { projectPath, modName, path, parent, buildRuntime });

        if (action === "register") {
          const r = await registerResource(client, config, path, buildRuntime);
          if ("error" in r) {
            const text = r.kind === "refused" ? `**Not registered: ${path}**\n\n${r.error}` : r.kind === "mode" ? r.error + formatConnectionStatus(client) : `**Not registered: ${path}**\n\n${r.error}${formatConnectionStatus(client)}`;
            return reply(text, true);
          }
          return reply(`**Registered resource: ${path}**\n\nWritten: ${r.meta}, GUID ${r.guid ?? "not found in its Name line"}${r.message ? `\n\n${r.message}` : ""}${formatConnectionStatus(client)}`);
        }

        if (action === "rebuild") {
          const modeErr = await ensureMode(client, "edit", `${action} resource`, true);
          if (modeErr) {
            return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
          }
        }

        if (action === "getInfo") {
          const result = await client.call<Record<string, unknown>>("GetResourceInfo", {
            path,
          });

          if (Number(result.status) !== 0 || !result.resourceName) {
            const first = result.message ? String(result.message) : `GetResourceInfo returned status ${String(result.status)} with no resourceName`;
            return { content: [{ type: "text" as const, text: `${first}\n\n**No resource info: ${path}**${formatConnectionStatus(client)}` }], isError: true };
          }

          const lines = [`**Resource Info**\n`];
          lines.push(`- **Path:** ${path}`);
          if (result.guid) lines.push(`- **GUID:** ${result.guid}`);
          if (result.type) lines.push(`- **Type:** ${result.type}`);
          if (result.size !== undefined) lines.push(`- **Size:** ${result.size}`);
          if (result.lastModified) lines.push(`- **Modified:** ${result.lastModified}`);
          if (result.dependencies && Array.isArray(result.dependencies)) {
            lines.push(`\n### Dependencies (${result.dependencies.length})`);
            for (const dep of result.dependencies) {
              lines.push(`- ${dep}`);
            }
          }

          const knownKeys = new Set(["guid", "type", "size", "lastModified", "dependencies", "path"]);
          for (const [key, val] of Object.entries(result)) {
            if (!knownKeys.has(key) && val !== undefined) {
              lines.push(`- **${key}:** ${typeof val === "object" ? JSON.stringify(val) : val}`);
            }
          }

          return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
        }

        const guard = action === "open" && (isWorldPath(path) || isProjectPath(path)) ? await client.checkWorldOpen(path) : undefined;
        if (guard && "refuse" in guard) return { content: [{ type: "text" as const, text: guard.refuse }], isError: true };
        if (guard) warn = `\n\n${guard.warn}`;

        const params: Record<string, unknown> = { action, path };
        if (buildRuntime !== undefined) params.buildRuntime = buildRuntime;

        const result = await client.call<Record<string, unknown>>("EMCP_WB_Resources", params);

        if (action === "open" && /^SetOpenedResource returned false/.test(String(result.message ?? ""))) {
          return {
            content: [{ type: "text" as const, text: `**Not opened: ${path}**\n\n${result.message}${warn}${formatConnectionStatus(client)}` }],
            isError: true,
          };
        }

        const actionLabels: Record<string, string> = {
          rebuild: `Rebuild requested for: ${path}. Workbench reports the result only in console.log.`,
          open: `Opened resource: ${path}`,
        };

        return {
          content: [
            {
              type: "text" as const,
              text: `**${actionLabels[action]}**${result.message && action !== "rebuild" ? `\n\n${result.message}` : ""}${warn}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error managing resource "${path}" (${action}): ${msg}${warn}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
