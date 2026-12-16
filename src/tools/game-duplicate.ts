import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  readFileSync,
  mkdirSync,
  existsSync,
  lstatSync,
} from "node:fs";
import { dirname, relative } from "node:path";
import { createNewFiles } from "../utils/rewrite-file.js";
import type { Config } from "../config.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { assertWritable, validateProjectPath } from "../utils/safe-path.js";
import { resolveGameDataPath, findLooseFile, resolveWriteAddon } from "../utils/game-paths.js";
import { generateGuid } from "../formats/guid.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { gameGuidMap } from "../pak/rdb.js";
import { findWorkbenchPids } from "../utils/workbench-image.js";
import { laneActingRefusal } from "../utils/lane-acting.js";
import {
  walkChain,
  readEtFile,
  mergeAncestryComponents,
  parseTopLevelComponents,
} from "../utils/prefab-ancestry.js";
import { resolveEffective } from "../formats/config-override.js";
import { serializeAll, tokenize } from "../formats/enfusion-text.js";

function withRootId(text: string, id: string): string {
  let toks: ReturnType<typeof tokenize>;
  try {
    toks = tokenize(text);
  } catch {
    return text;
  }
  let depth = 0;
  for (const [k, t] of toks.entries()) {
    if (t.t === "{") depth++;
    else if (t.t === "}") depth--;
    else if (depth === 1 && t.v === "ID" && (toks[k - 1]?.endLine ?? 0) < t.line) {
      const v = toks[k + 1];
      if (v?.t === "s" && /^[0-9A-Fa-f]{16}$/.test(v.v) && !(toks[k + 2]?.t === "{" && toks[k + 2].line === v.endLine)) return text.slice(0, v.start) + `"${id}"` + text.slice(v.end);
    }
  }
  return text;
}

export function registerGameDuplicate(
  server: McpServer,
  config: Config,
  client: WorkbenchClient
): void {
  server.registerTool(
    "game_duplicate",
    {
      description:
        "Duplicate a base game prefab (.et) or config (.conf) into your mod folder for editing. " +
        "Reads the file from game data or .pak archives, resolves the full ancestor chain, and injects " +
        "inherited components so the duplicate is a complete representation of what the entity provides. " +
        "Writes the file to your mod's directory, then registers it with Workbench so it gets a new resource GUID. " +
        "Mirrors the Workbench right-click → Duplicate workflow. " +
        "Set flatten=true to bake all ancestor components into a standalone prefab with no parent reference. " +
        "Use asset_search to find the source path (with GUID) first.",
      inputSchema: {
        sourcePath: z
          .string()
          .describe(
            "Source prefab path: either a GUID reference like '{657590C1EC9E27D3}Prefabs/Groups/OPFOR/Group_USSR_LightFireTeam.et' " +
            "or a bare relative path like 'Prefabs/Groups/OPFOR/Group_USSR_LightFireTeam.et'"
          ),
        destPath: z
          .string()
          .describe(
            "Destination path within your mod folder, relative to the addon root " +
            "(e.g., 'Prefabs/Groups/MyCustomGroup.et'). Must end in .et"
          ),
        modName: z
          .string()
          .optional()
          .describe(
            "Addon folder name under ENFUSION_PROJECT_PATH or ENFUSION_ADDONS_DIR (e.g., 'MyMod'). " +
            "modName or projectPath is required; writes never default to ENFUSION_DEFAULT_MOD."
          ),
        projectPath: z
          .string()
          .optional()
          .describe("Addon root path, for an addon outside the project path. Wins over modName."),
        flatten: z
          .boolean()
          .default(false)
          .describe(
            "When false (default), keeps the parent reference and includes ancestor components as overridable " +
            "entries with original GUIDs preserved. " +
            "When true, strips the parent reference and bakes all ancestor components into the copy, producing " +
            "a fully standalone prefab."
          ),
        register: z
          .boolean()
          .default(true)
          .describe(
            "Register the duplicated file with Workbench after writing (assigns a new GUID). " +
            "Requires Workbench to be running. Set false to write the file without registering."
          ),
      },
    },
    async ({ sourcePath, destPath, modName, projectPath, flatten, register }) => {
      const bareSourcePath = sourcePath.replace(/^\{[0-9A-Fa-f]{16}\}/, "");

      let sourceFile: string | null = null;
      let sourceLabel = "";

      if (config.extractedPath && existsSync(config.extractedPath)) {
        sourceFile = findLooseFile(config.extractedPath, bareSourcePath);
        if (sourceFile) sourceLabel = "(extracted library)";
      }

      if (!sourceFile) {
        const gameDataPath = resolveGameDataPath(config.gamePath);
        if (!gameDataPath) {
          return {
            content: [{ type: "text", text: `Base game not found at ${config.gamePath}.` }],
            isError: true,
          };
        }
        sourceFile = findLooseFile(gameDataPath, bareSourcePath);
        if (sourceFile) sourceLabel = "(pak loose files)";
      }

      let pakContent: string | null = null;
      if (!sourceFile) {
        const vfs = PakVirtualFS.get(config.gamePath);
        if (vfs?.exists(bareSourcePath)) {
          const twins = vfs.caseTwins(bareSourcePath);
          if (twins) return { content: [{ type: "text", text: `${bareSourcePath} is two files whose paths differ only in case (${twins.join(", ")}); neither is copied.` }], isError: true };
          pakContent = vfs.readTextFile(bareSourcePath);
          sourceLabel = "(.pak archives)";
        }
      }

      if (!sourceFile && pakContent === null) {
        return {
          content: [
            {
              type: "text",
              text: `Source file not found: ${bareSourcePath}\n` +
                (config.extractedPath ? `Searched extracted library: ${config.extractedPath}\n` : "") +
                `Searched pak loose files under: ${config.gamePath}\n` +
                `Use asset_search to verify the path exists.`,
            },
          ],
          isError: true,
        };
      }

      const target = resolveWriteAddon(config, { projectPath, modName });
      if ("error" in target) {
        return { content: [{ type: "text", text: target.error }], isError: true };
      }
      const addonDir = target.dir;

      let absDestPath: string;
      try {
        absDestPath = validateProjectPath(addonDir, destPath.replace(/\\/g, "/"));
      } catch {
        return {
          content: [{ type: "text", text: `Invalid destination path: ${destPath}` }],
          isError: true,
        };
      }

      const rel = relative(addonDir, absDestPath).replace(/\\/g, "/");
      if (gameGuidMap(config.gamePath).has(rel.toLowerCase())) {
        return {
          content: [{ type: "text", text: `Refused: ${rel} is a base-game path. Pick another destPath, or use config_override to override the base resource.` }],
          isError: true,
        };
      }

      const taken = [absDestPath, `${absDestPath}.meta`].find((p) => lstatSync(p, { throwIfNoEntry: false }));
      if (taken) {
        return {
          content: [{ type: "text", text: `Destination already exists: ${taken}` }],
          isError: true,
        };
      }

      let rawContent: string;
      try {
        rawContent = pakContent ?? readFileSync(sourceFile!, "utf-8");
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Failed to read source file: ${msg}` }],
          isError: true,
        };
      }

      const newEntityId = generateGuid();
      let ancestryNote = "";
      let finalContent = rawContent;

      if (/\.et$/i.test(bareSourcePath)) {
        const gameConfig = { ...config, projectPath: "" };
        const { levels, warnings } = walkChain(bareSourcePath, gameConfig, undefined, rawContent);

        if (flatten) {
          let eff: ReturnType<typeof resolveEffective> = null;
          const unread: string[] = [];
          const read = (p: string) => {
            const text = p === bareSourcePath ? rawContent : readEtFile(p, gameConfig);
            if (text === null) unread.push(p);
            return text;
          };
          try {
            eff = resolveEffective(read, bareSourcePath);
          } catch (e) {
            warnings.push(e instanceof Error ? e.message : String(e));
          }
          if (unread.length) warnings.push(`Could not read: ${unread.join(", ")}`);
          if (!eff || eff.chain.length > 12 || warnings.length > 0) {
            return {
              content: [{ type: "text", text: `Refused flatten: could not merge the whole ancestry of ${bareSourcePath}.` + (warnings.length ? ` ${warnings.join("; ")}` : "") + " Duplicate it with flatten=false." }],
              isError: true,
            };
          }
          if (eff.chain.length > 1) {
            const eol = rawContent.includes("\r\n") ? "\r\n" : "\n";
            finalContent = serializeAll([{ ...eff.root, inheritance: undefined }], eol) + eol;
            ancestryNote = `\n\nAncestry: merged ${eff.chain.length} level(s) into one standalone prefab.\nParent reference stripped (flatten=true).`;
          }
        } else if (levels.length > 1) {
          try {
            const merged = mergeAncestryComponents(levels, false);

            const topLevelByDepth = new Map<number, Set<string>>();
            for (const level of levels) {
              const topMap = parseTopLevelComponents(level.rawContent);
              topLevelByDepth.set(level.depth, new Set(topMap.keys()));
            }

            const existingGuids = new Set(parseTopLevelComponents(rawContent).keys());

            const injected: string[] = [];
            const fragments: string[] = [];

            for (const [guid, { comp, source }] of merged) {
              if (existingGuids.has(guid)) continue;
              if (source.depth === levels.length - 1) continue;

              if (!topLevelByDepth.get(source.depth)?.has(guid)) continue;

              fragments.push(`  ${comp.typeName} "{${comp.guid}}" {${comp.rawBody}  }`);
              injected.push(`${comp.typeName} (from [${source.depth}] ${source.path})`);
            }

            if (fragments.length > 0) {
              const componentsMatch = /^([ \t]*components\s*\{)/m.exec(finalContent);
              if (componentsMatch) {
                const insertPos = componentsMatch.index + componentsMatch[0].length;
                finalContent =
                  finalContent.slice(0, insertPos) +
                  "\n" + fragments.join("\n") +
                  finalContent.slice(insertPos);
              } else {
                const lastBrace = finalContent.lastIndexOf("}");
                finalContent =
                  finalContent.slice(0, lastBrace) +
                  " components {\n" + fragments.join("\n") + "\n }\n" +
                  finalContent.slice(lastBrace);
              }
            }

            const levelCount = levels.length;
            ancestryNote = `\n\nAncestry: resolved ${levelCount} level(s), injected ${injected.length} inherited component(s).`;
            if (injected.length > 0) {
              ancestryNote += `\nInjected: ${injected.join(", ")}`;
            }
            if (warnings.length > 0) {
              ancestryNote += `\nWarnings: ${warnings.join("; ")}`;
            }
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return {
              content: [{ type: "text", text: `Failed to process ancestry: ${msg}` }],
              isError: true,
            };
          }
        }
      }

      finalContent = withRootId(finalContent, newEntityId);

      const held = register ? laneActingRefusal(config, "registering the copied resource", false) : undefined;
      const viaWorkbench = register && !held && findWorkbenchPids(config).length > 0;
      const resourceGuid = generateGuid();
      try {
        assertWritable(config, addonDir, absDestPath, `${absDestPath}.meta`);
        mkdirSync(dirname(absDestPath), { recursive: true });
        createNewFiles([[absDestPath, finalContent], ...(viaWorkbench ? [] : [[`${absDestPath}.meta`, `MetaFileClass {\n Name "{${resourceGuid}}${rel}"\n}\n`] as [string, string]])]);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Failed to write file: ${msg}` }],
          isError: true,
        };
      }

      if (viaWorkbench) {
        try {
          const regResp = await client.call<{ status: string; message?: string }>(
            "EMCP_WB_Resources",
            { action: "register", path: absDestPath, buildRuntime: false },
            { timeout: 30000, tolerateErrorStatus: true }
          );

          if (regResp.status !== "ok" || !existsSync(`${absDestPath}.meta`)) {
            throw new Error(regResp.status !== "ok" ? (regResp.message ?? JSON.stringify(regResp)) : `${regResp.message ?? "Workbench answered ok"}, but ${absDestPath}.meta does not exist, so the copy is not registered`);
          }
          const guidNote = `Registered with Workbench: a new GUID has been assigned.`;

          return {
            content: [
              {
                type: "text",
                text: [
                  `**Prefab duplicated successfully**`,
                  `- Source: ${sourcePath}`,
                  `- Copied from: ${sourceFile ?? bareSourcePath} ${sourceLabel}`,
                  `- Saved to: ${absDestPath}`,
                  ``,
                  guidNote,
                  `Use wb_resources getInfo or wb_prefabs getGuid to look up the new GUID.`,
                  ``,
                  `**Next steps:**`,
                  `1. Edit the .et file to customize it.`,
                  `2. Reference it as {GUID}${destPath} in your prefabs.`,
                ].join("\n") + ancestryNote,
              },
            ],
          };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return {
            content: [
              {
                type: "text",
                text: [
                  `**File copied but Workbench registration failed**`,
                  `- Saved to: ${absDestPath}`,
                  `- Registration error: ${msg}`,
                  ``,
                  `To assign a GUID manually: in Workbench Resource Browser, right-click the file and register it.`,
                ].join("\n") + ancestryNote,
              },
            ],
            isError: true,
          };
        }
      }

      return {
        content: [
          {
            type: "text",
            text: [
              `**Copied with a new GUID**`,
              `- Source: ${sourcePath} ${sourceLabel}`,
              `- Saved to: ${absDestPath} (+ .meta)`,
              `- Reference it as: \`{${resourceGuid}}${rel}\``,
            ].join("\n") + ancestryNote + (held ? `\n- Registration not confirmed. ${held}` : ""),
          },
        ],
      };
    }
  );
}
