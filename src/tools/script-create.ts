import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { existsSync } from "node:fs";
import { writeNewFiles } from "../utils/write-new-files.js";
import { resolve, join } from "node:path";
import type { Config } from "../config.js";
import type { SearchEngine } from "../index/search-engine.js";
import {
  generateScript,
  getScriptModuleFolder,
  getScriptFilename,
  type ScriptType,
} from "../templates/script.js";
import { assertWritable, validateFilename, validateEnforceIdentifier } from "../utils/safe-path.js";
import { resolveWriteAddon } from "../utils/game-paths.js";
import { findWorkbenchPids } from "../utils/workbench-image.js";

const MODIFIERS = new Set(["override", "static", "protected", "private", "sealed", "event"]);
const ATTRIBUTE_TYPE = /^[A-Za-z_]\w*(<[A-Za-z_]\w*(,\s*[A-Za-z_]\w*)?>)?$/;

function closedSignature(method: string): boolean {
  let depth = 0;
  for (const ch of method) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0 && method.trimEnd().endsWith(")");
}

export function registerScriptCreate(server: McpServer, config: Config, searchEngine?: SearchEngine): void {
  server.registerTool(
    "script_create",
    {
      description:
        "Create a new Enforce Script (.c) file in an addon's Scripts/Game. Generates a properly structured script from a template with correct class hierarchy and method stubs. When parentClass is specified and no explicit methods are given, automatically looks up overridable methods from the API index. Needs modName or projectPath (an addon root with a .gproj); without one the code is returned unwritten.",
      inputSchema: {
        className: z
          .string()
          .min(1)
          .describe(
            "Full class name including prefix (e.g., 'TAG_MyComponent', 'MCM_GameMode')"
          ),
        scriptType: z
          .enum(["modded", "component", "gamemode", "action", "entity", "manager", "basic"])
          .describe(
            "Script template type. 'modded' overrides an existing class. 'component' creates a ScriptComponent. 'gamemode' creates a game mode. 'action' creates an interactive UserAction. 'entity' creates a standalone entity. 'manager' creates a singleton class. 'basic' creates a plain class."
          ),
        parentClass: z
          .string()
          .optional()
          .describe(
            "Parent class to extend. Required for 'modded'. Uses sensible defaults for other types (e.g., ScriptComponent for 'component')."
          ),
        methods: z
          .array(z.string())
          .optional()
          .describe(
            "Method signatures to stub out (e.g., ['void OnGameStart()', 'bool CanPerform(IEntity user)']). Uses default methods per type if omitted."
          ),
        description: z
          .string()
          .optional()
          .describe("Description comment at the top of the file"),
        projectPath: z
          .string()
          .optional()
          .describe("Addon root path. Wins over modName. modName or projectPath is required to write."),
        modName: z
          .string()
          .optional()
          .describe("Addon folder under the project path or ENFUSION_ADDONS_DIR."),
        attributes: z
          .array(
            z.object({
              type: z.string().describe("Enforce type, e.g. 'float', 'ResourceName', 'array<string>'"),
              name: z.string().describe("Field name, e.g. 'm_fRate'"),
              default: z.string().optional().describe("Default value as written in the Attribute, e.g. '3'"),
              desc: z.string().optional().describe("Description shown in Workbench"),
            })
          )
          .optional()
          .describe("(component, entity) [Attribute] fields to add"),
        replicated: z
          .boolean()
          .optional()
          .describe("(component) Add one replicated property (RplProp) with an authority-checked setter; the prefab needs an RplComponent"),
      },
    },
    async ({ className, scriptType, parentClass, methods, description, projectPath, modName, attributes, replicated }) => {
      const target = resolveWriteAddon(config, { projectPath, modName });

      try {
        validateFilename(className);
        validateEnforceIdentifier(className);
        for (const a of attributes ?? []) {
          validateEnforceIdentifier(a.name);
          if (!ATTRIBUTE_TYPE.test(a.type)) throw new Error(`Invalid attribute type: ${a.type}`);
        }

        const unsigned = methods?.find((m) => !closedSignature(m) || m.split("(")[0].trim().split(/\s+/).filter((w) => !MODIFIERS.has(w)).length < 2);
        if (unsigned !== undefined) {
          throw new Error(`Method "${unsigned}" needs its full signature: return type, name and arguments, for example "void OnPostInit(IEntity owner)". Look it up with api_search.`);
        }

        let dynamicMethods: string[] | undefined;
        if (!methods && searchEngine && parentClass && (scriptType === "modded" || scriptType === "gamemode")) {
          const cls = searchEngine.getClass(parentClass);
          if (cls) {
            const allMethods = [
              ...(cls.methods || []),
              ...(cls.protectedMethods || []),
            ];
            const overridable = allMethods.filter((m) =>
              !/\b(proto|static)\b/.test(m.signature) &&
              (/^(On|EOn|Can|Handle)/.test(m.name) || /\bevent\b/.test(m.signature))
            );
            if (overridable.length > 0) {
              dynamicMethods = overridable
                .slice(0, 8)
                .map((m) => m.signature.replace(/\bevent\s+/, ""));
            }
          }
        }

        const code = generateScript({
          className,
          scriptType: scriptType as ScriptType,
          parentClass,
          methods,
          dynamicMethods,
          description,
          attributes,
          replicated,
        });

        if (!("error" in target)) {
          const moduleFolder = getScriptModuleFolder(scriptType as ScriptType);
          const filename = getScriptFilename(className);
          const targetDir = resolve(target.dir, moduleFolder);
          const targetPath = join(targetDir, filename);

          if (config.profile === undefined && existsSync(targetPath)) {
            assertWritable(config, target.dir, targetPath);
            return {
              content: [
                {
                  type: "text",
                  text: `File already exists: ${moduleFolder}/${filename}\n\nGenerated code (not written):\n\n\`\`\`c\n${code}\`\`\``,
                },
              ],
            };
          }

          const workbenchNote = config.profile === undefined && findWorkbenchPids(config).length > 0
            ? "\n\nWorkbench is open: it auto-rebuilds on .c changes, which ends a running Play session. Check with wb_validate or wb_reload."
            : "";
          await writeNewFiles(config, target.dir, [{ path: targetPath, content: code }]);
          return {
            content: [
              {
                type: "text",
                text: `Script created: ${moduleFolder}/${filename}\n\n\`\`\`c\n${code}\`\`\`${workbenchNote}`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: "text",
              text: `${target.error}\n\nGenerated code (not written):\n\n\`\`\`c\n${code}\`\`\``,
            },
          ],
          isError: true,
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text", text: `Error creating script: ${msg}` }],
        isError: true,
        };
      }
    }
  );
}
