import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { mkdirSync, existsSync, readFileSync, lstatSync } from "node:fs";
import { createNewFiles } from "../utils/rewrite-file.js";
import { resolve, join, basename, relative, isAbsolute } from "node:path";
import type { Config } from "../config.js";
import { entityTemplateMeta } from "../formats/config-override.js";
import { generateGuid } from "../formats/guid.js";
import { resourceName } from "../pak/rdb.js";
import { findGproj, findLooseFile, resolveGameDataPath, resolveWriteAddon } from "../utils/game-paths.js";
import { stripGuid } from "../formats/config-override.js";
import { nearestInGame, nearestInLayers, recoverInGame, recoverInLayers, recoveredLine, type Recovered } from "./asset-search.js";
import { gameSource } from "./game-read.js";
import { buildStack, kindOf, makeLayer, packedVfs, onePathOfGuid, refuseCaseTwins, subdirs, type Layer } from "../pak/stack.js";
import { addonForm, addonOfFile } from "../utils/path-forms.js";
import { PakVirtualFS } from "../pak/vfs.js";
import {
  generatePrefab,
  getPrefabSubdirectory,
  getPrefabFilename,
  type PrefabType,
  type ComponentDef,
} from "../templates/prefab.js";
import { recipeLoader } from "../templates/recipe-loader.js";
import {
  walkChain,
  readEtFile,
  mergeAncestryComponents,
  mergeTopLevelComponents,
  parseTopLevelComponents,
  type AncestorLevel,
  type ParsedComponent,
} from "../utils/prefab-ancestry.js";
import { checkComponentDependencies } from "../utils/component-dependencies.js";
import { assertWritable, realPathOf, validateFilename } from "../utils/safe-path.js";

function formatReport(
  levels: AncestorLevel[],
  warnings: string[],
  includeRaw: boolean
): string {
  const lines: string[] = [];

  lines.push("=== Prefab Inheritance Chain ===");
  for (const level of levels) {
    const tag = level.depth === levels.length - 1 ? "  ← this file" : "";
    lines.push(`  [${level.depth}] ${level.path}  [${level.entityClass}]${tag}`);
  }

  if (warnings.length > 0) {
    lines.push("");
    for (const w of warnings) lines.push(`  WARNING: ${w}`);
  }

  const merged = mergeAncestryComponents(levels);

  const depWarnings = checkComponentDependencies(
    Array.from(merged.values()).map(({ comp }) => comp)
  );
  if (depWarnings.length > 0) {
    lines.push("");
    lines.push("=== Component Dependency Warnings ===");
    for (const w of depWarnings) lines.push(`  WARNING: ${w}`);
  }

  lines.push("");
  lines.push("=== Merged Components ===");

  if (merged.size === 0) {
    lines.push("  (no components found in chain)");
  }

  for (const [, { comp, source }] of merged) {
    const isLeaf = source.depth === levels.length - 1;
    const srcTag = isLeaf ? "← this file" : `inherited from [${source.depth}]: ${source.path}`;
    lines.push("");
    lines.push(`[${comp.typeName} {${comp.guid}}]  ${srcTag}`);
    for (const bl of comp.rawBody.split("\n")) {
      if (bl.trim()) lines.push(`  ${bl}`);
    }
  }

  if (includeRaw) {
    lines.push("");
    lines.push("=== Raw File Contents ===");
    for (const level of levels) {
      lines.push(`\n--- [${level.depth}] ${level.path} ---\n${level.rawContent}`);
    }
  }

  return lines.join("\n");
}

function extractedLayer(dir: string): Layer {
  const l = makeLayer({ id: "extracted", guid: "", title: "", source: "loose", dir }, 0);
  const at = (p: string) => {
    const found = findLooseFile(dir, stripGuid(p));
    return found ? relative(dir, found) : p;
  };
  return {
    ...l, unpacked: true,
    exists: (p) => l.exists(at(p)), read: (p) => l.read(at(p)), guidOf: (p) => l.guidOf(at(p)),
    spelling: (p) => l.spelling(at(p))?.replace(/^data\d*\//i, ""),
  };
}

export function prefabForm(config: Config, path: string | undefined, projectPath: string | undefined): { path?: string; projectPath?: string } | string {
  if (!path) return { path, projectPath };
  const named = addonForm(path);
  const vanilla = (rel: string) => {
    const base = projectPath || config.projectPath;
    const bare = stripGuid(rel);
    const packedHas = (r: string) => {
      try {
        return !!packedVfs(r)?.exists(bare);
      } catch {
        return false;
      }
    };
    const roots = !base ? [] : [base, ...(findGproj(base) ? [] : subdirs(base))];
    const over = roots.find((r) => existsSync(join(r, bare)) || (r === base && (!!projectPath || !!findGproj(r)) && packedHas(r)));
    return over
      ? `${bare} is overridden by ${basename(over)}; prefab inspect shows the override, so read the base game copy with game_read.`
      : { path: rel, projectPath };
  };
  let dir: string | undefined, rel: string;
  if (named.addon) {
    let top: Layer | undefined;
    try {
      top = buildStack(config, named.addon).layers.at(-1);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    if (!top) return `No addon "${named.addon}"`;
    if (!stripGuid(named.path)) return `Give the path after the GUID: $${named.addon}:{GUID}path.`;
    if (top.kind === "vanilla") return vanilla(named.path);
    if (top.kind !== "loose") return `${named.addon} is a packed ${top.kind} addon; prefab inspect reads loose projects and the base game. Read its files with game_read and addon "${named.addon}".`;
    dir = top.root;
    rel = named.path;
    if (!existsSync(join(dir, stripGuid(rel)))) return `${stripGuid(rel)} is not in ${named.addon} (${dir}).`;
  } else {
    const file = isAbsolute(path) ? addonOfFile(path) : undefined;
    if (!file) return { path, projectPath };
    const base = resolveGameDataPath(config.gamePath);
    const same = (a: string, b: string) => resolve(a).toLowerCase() === resolve(b).toLowerCase();
    if (base && same(file.dir, base)) return vanilla(file.path);
    dir = file.dir;
    rel = file.path;
    const inside = (root: string, d: string) => {
      const r = relative(root, d);
      return !!r && !/^\.\.([\\/]|$)/.test(r) && !isAbsolute(r);
    };
    const real = (p: string) => {
      try {
        return realPathOf(p);
      } catch {
        return p;
      }
    };
    const ws = config.workshopPath;
    const inWorkshop = !!ws && (inside(resolve(ws).toLowerCase(), resolve(dir).toLowerCase()) || inside(real(ws), real(dir)));
    const kind = inWorkshop ? "workshop" : kindOf(dir, "loose");
    if (kind !== "loose") return `${dir} is a packed ${kind} addon; prefab inspect reads loose projects and the base game. Read its files with game_read.`;
  }
  if (projectPath && resolve(projectPath).toLowerCase() !== resolve(dir).toLowerCase()) return `The path names addon ${dir}, but projectPath is ${projectPath}: pass one of them.`;
  return { path: rel, projectPath: dir };
}

export function registerPrefab(server: McpServer, config: Config): void {
  server.registerTool(
    "prefab",
    {
      description:
        "Default action: inspect. Create or inspect Arma Reforger prefab (.et) files.\n\n" +
        "action=create: Create a new Entity Template (.et) prefab file for an Arma Reforger mod. Generates a properly structured prefab with components in valid Enfusion text serialization format. " +
        "Writes a child prefab of parentPrefab (or the recipe's parent) as {GUID}path, with the parent's root class, only the components that set a value " +
        "(each reusing the parent's component ID), and a .meta. Needs modName or projectPath (an addon root with a .gproj). " +
        "IMPORTANT: For 'interactive' and other visible prefabs, the MeshObject component MUST have its 'Object' property set to a base game .xob model path or the entity will be invisible in-game; find a model with asset_search type 'model'. " +
        "Both actions flag known hard component-dependency violations as warnings (rules: arma-knowledge component-anatomy-and-dependencies.md).\n\n" +
        "action=inspect: Inspect an Arma Reforger prefab (.et file) and its full inheritance chain. " +
        "Reads each ancestor prefab, parses all components, and returns a fully merged view " +
        "showing which ancestor each component comes from. " +
        "Child values override parent values (matched by component GUID). " +
        "Use this to understand the complete component set of a prefab, including all " +
        "inherited values not visible in the prefab file itself.",
      inputSchema: {
        action: actionArg(["create", "inspect"], "inspect").describe(
          "Action to perform: 'create' to generate a new prefab file, 'inspect' to view the full inheritance chain of an existing prefab."
        ),
        name: z
          .string()
          .min(1)
          .optional()
          .describe("(create) Prefab name (e.g., 'MySpawnPoint', 'CustomVehicle')"),
        prefabType: z
          .enum([
            "firearm",
            "attachment",
            "ground_vehicle",
            "air_vehicle",
            "character",
            "prop",
            "building",
            "item",
            "group",
            "spawnpoint",
            "gamemode",
            "generic",
          ])
          .optional()
          .describe(
            "(create) Prefab template type. Determines the root entity type, default components, and file location."
          ),
        variant: z
          .string()
          .optional()
          .describe(
            "(create) Optional recipe variant (e.g., 'handgun' for firearm, 'rifle', 'launcher', 'machinegun'). " +
            "Variants specialize the recipe with different base parents and placeholder components."
          ),
        parentPrefab: z
          .string()
          .optional()
          .describe(
            "(create) Parent prefab to inherit from (e.g., '{GUID}Prefabs/Weapons/AK47.et'). Omit to create a standalone prefab."
          ),
        components: z
          .array(
            z.object({
              type: z.string().describe("Component class name (e.g., 'RigidBody', 'MeshObject')"),
              guid: z
                .string()
                .regex(/^[0-9A-Fa-f]{16}$/)
                .optional()
                .describe("16-hex ID of the parent component to override, needed when the parent has this type more than once"),
              properties: z
                .record(z.string())
                .optional()
                .describe("Component property key-value pairs"),
            })
          )
          .optional()
          .describe("(create) Additional components to add beyond the defaults for this prefab type"),
        description: z
          .string()
          .optional()
          .describe(
            "(create) Description for the prefab. Used as the display name in Game Master."
          ),
        includeAncestry: z
          .boolean()
          .default(true)
          .describe(
            "(create) Resolve the parent chain so the root class is the parent's and each component reuses the parent's ID " +
            "for its type (an override, not a second component). Defaults to true. Set false to skip it (IDs may then duplicate)."
          ),
        path: z.string().optional().describe(
          "(inspect) Relative prefab path, e.g. 'Prefabs/Weapons/Handguns/M9/Handgun_M9.et'. " +
          "A leading {GUID} prefix is accepted and stripped automatically."
        ),
        include_raw: z.boolean().default(false).describe(
          "(inspect) Include the full raw .et text for each ancestor at the bottom of the report."
        ),
        projectPath: z
          .string()
          .optional()
          .describe("Addon root path / mod project root. (create) Wins over modName; modName or projectPath is required to write."),
        modName: z
          .string()
          .optional()
          .describe("(create) Addon folder under the project path or ENFUSION_ADDONS_DIR."),
      },
    },
    async (params) => {
      const { action } = params;

      if (action === "create") {
        const { name, prefabType, variant, parentPrefab, components, description, includeAncestry, projectPath, modName } = params;

        try {
          if (!name) {
            return {
              content: [{ type: "text", text: "Error creating prefab: 'name' is required for action=create" }],
              isError: true,
            };
          }
          if (!prefabType) {
            return {
              content: [{ type: "text", text: "Error creating prefab: 'prefabType' is required for action=create" }],
              isError: true,
            };
          }

          validateFilename(name);

          let recipe;
          try {
            recipe = recipeLoader.getRecipe(prefabType as PrefabType, variant as string | undefined);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            return {
              content: [{ type: "text", text: `Error loading recipe: ${msg}` }],
              isError: true,
            };
          }

          const target = resolveWriteAddon(config, { projectPath, modName });
          const addonDir = "error" in target ? undefined : target.dir;

          const parent = parentPrefab || recipe.defaultParent;
          let rootClass: string | undefined;
          let parentComponents: { type: string; guid: string }[] | undefined;
          let parentTop: ParsedComponent[] = [];
          let ancestryNote = "";

          if (parent && includeAncestry) {
            const { levels, warnings } = walkChain(parent, config, addonDir);
            if (levels.length === 0) {
              return {
                content: [{
                  type: "text",
                  text: `Parent not found: ${parent} (checked the addon and the game data). Use asset_search to get the exact path, or pass includeAncestry=false.` +
                    (warnings.length > 0 ? `\nWarnings: ${warnings.join("; ")}` : ""),
                }],
                isError: true,
              };
            }
            rootClass = levels[levels.length - 1].entityClass;
            parentTop = [...mergeTopLevelComponents(levels).values()].map(({ comp }) => comp);
            parentComponents = parentTop.map((c) => ({ type: c.typeName, guid: c.guid }));
            ancestryNote = `\n\nParent chain: ${levels.length} level(s), ${parentComponents.length} top-level component(s); components of those types override them by ID.`;
            if (warnings.length > 0) ancestryNote += `\nWarnings: ${warnings.join("; ")}`;
          } else if (parent) {
            ancestryNote = `\n\nincludeAncestry=false: component IDs were not matched to the parent, so a type the parent already has is added a second time.`;
          }

          let parentName = parent;
          if (parent && !/^\{[0-9A-Fa-f]{16}\}/.test(parent)) {
            const metaPath = addonDir ? join(addonDir, `${parent}.meta`) : "";
            const addonName = metaPath && existsSync(metaPath) ? /Name\s+"([^"]+)"/.exec(readFileSync(metaPath, "utf-8"))?.[1] : undefined;
            parentName = resourceName(config.gamePath, parent) ?? addonName ?? parent;
            if (parentName === parent) ancestryNote += `\nWarning: parent written without GUID (not found in the game resource database or the addon).`;
          }

          const content = generatePrefab({
            name,
            prefabType: prefabType as PrefabType,
            variant: variant as string | undefined,
            parentPrefab: parentName,
            components: components as ComponentDef[] | undefined,
            description,
            rootClass,
            parentComponents,
          });

          const checklist = recipe.postCreateNotes.length > 0
            ? "\n\nRequired follow-up:\n" + recipe.postCreateNotes.map((note) => `[ ] ${note}`).join("\n")
            : "";

          const depWarnings = checkComponentDependencies([
            ...new Map([...parentTop, ...parseTopLevelComponents(content).values()].map((c) => [c.guid, c])).values(),
          ]);
          const depWarningsNote = depWarnings.length > 0
            ? "\n\nComponent dependency warnings:\n" + depWarnings.map((w) => `  WARNING: ${w}`).join("\n")
            : "";

          if (!("error" in target)) {
            const subdir = getPrefabSubdirectory(prefabType as PrefabType, variant as string | undefined);
            const filename = getPrefabFilename(name);
            const targetDir = resolve(target.dir, subdir);
            const targetPath = join(targetDir, filename);

            assertWritable(config, target.dir, targetPath, `${targetPath}.meta`);
            mkdirSync(targetDir, { recursive: true });

            const taken = [targetPath, `${targetPath}.meta`].find((p) => lstatSync(p, { throwIfNoEntry: false }));
            if (taken) {
              return {
                content: [
                  {
                    type: "text",
                    text: `File already exists: ${relative(target.dir, taken).replace(/\\/g, "/")}\n\nGenerated content (not written):\n\n\`\`\`\n${content}\n\`\`\`${checklist}${depWarningsNote}${ancestryNote}`,
                  },
                ],
                isError: true,
              };
            }

            const resourcePath = `${subdir}/${filename}`;
            const resourceGuid = generateGuid();
            createNewFiles([[targetPath, content], [`${targetPath}.meta`, entityTemplateMeta(resourceGuid, resourcePath)]]);

            const variantTag = variant ? ` (variant: ${variant})` : "";
            const parentLine = parentName ? `\nParent: ${parentName}${rootClass ? `  [${rootClass}]` : ""}` : "";
            return {
              content: [
                {
                  type: "text",
                  text: `Prefab created: ${resourcePath} (+ .meta)\nReference it as: {${resourceGuid}}${resourcePath}${parentLine}\nType: ${prefabType}${variantTag}\n\n\`\`\`\n${content}\n\`\`\`${checklist}${depWarningsNote}${ancestryNote}` +
                    `\n\nNot registered yet: open the addon in Workbench or run one headless Workbench scan before a server test.`,
                },
              ],
            };
          }

          return {
            content: [
              {
                type: "text",
                text: `${target.error}\n\nGenerated prefab (not written):\n\n\`\`\`\n${content}\n\`\`\`${checklist}${depWarningsNote}${ancestryNote}`,
              },
            ],
            isError: true,
          };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          return {
            content: [{ type: "text", text: `Error creating prefab: ${msg}` }],
            isError: true,
          };
        }
      }

      const { include_raw } = params;
      const form = prefabForm(config, params.path, params.projectPath);
      if (typeof form === "string") return { content: [{ type: "text" as const, text: `Could not read prefab: ${params.path}\n${form}` }], isError: true as const };
      const { path: inputPath, projectPath } = form;

      try {
        if (!inputPath) {
          return {
            content: [{ type: "text", text: "Error: 'path' is required for action=inspect" }],
            isError: true,
          };
        }

        const bare = stripGuid(inputPath).replace(/\\/g, "/");
        const root = projectPath || (config.projectPath && findGproj(config.projectPath) ? config.projectPath : undefined);
        let { levels, warnings }: ReturnType<typeof walkChain> = bare ? walkChain(inputPath, config, root) : { levels: [], warnings: [] };
        const basePath = resolveGameDataPath(config.gamePath);
        const base = projectPath || config.projectPath;
        const projects = () => (!base ? [] : findGproj(base) ? [{ dir: base, source: kindOf(base, "loose") }]
          : subdirs(base).filter((d) => findGproj(d)).map((dir) => ({ dir, source: "loose" as const })))
          .map(({ dir, source }, i) => makeLayer({ id: basename(dir), guid: "", title: "", source, dir }, i + 1));
        const layers = () => [...(config.extractedPath ? [extractedLayer(config.extractedPath)] : []), ...projects()];
        const fail = (why: string) => ({ content: [{ type: "text" as const, text: `Could not read prefab: ${inputPath}\n${why}` }], isError: true as const });
        const recoverIn = (raw: string) => (basePath ? recoverInGame(raw, basePath, config.gamePath, layers()) : recoverInLayers(raw, layers()));
        const inGame = (path: string) => !!basePath && (existsSync(join(basePath, path)) || !!PakVirtualFS.get(config.gamePath)?.exists(path));
        const asked = /^\{([0-9A-Fa-f]{16})\}/.exec(inputPath)?.[1].toUpperCase();
        let recovered: Recovered | null = null;
        let also = "";
        if (asked) {
          const hits = projects().reverse().flatMap((l) => { const path = onePathOfGuid([l], asked, bare)?.path; return path ? [{ l, path }] : []; });
          if (hits.length > 1) return fail(`GUID {${asked}} is in more than one project (${hits.map((h) => h.l.id).join(", ")}) and their load order is not known here; pass one of them as projectPath`);
          const [hit] = hits;
          const byGuid: Recovered | null = hit
            ? { path: hit.path, label: hit.l.id, layer: hit.l, shadowed: inGame(hit.path) ? ["vanilla"] : [], why: "the file of that GUID" }
            : gameSource(config)?.recover(`{${asked}}`, bare) ?? null;
          const owner = projects().find((l) => l.exists(bare));
          const extracted = !owner && layers().some((l) => l.exists(bare));
          const exact = levels.length && !extracted && byGuid?.path.toLowerCase() === bare.toLowerCase() && byGuid.layer?.root === owner?.root;
          if (byGuid && !/\.et$/i.test(byGuid.path)) return fail(`${byGuid.path} is not a prefab (.et)`);
          if (!byGuid && !bare) return fail(`No file has GUID {${asked}}`);
          if (!byGuid) also = `No file has GUID {${asked}}; the path was used instead\n`;
          else if (!exact) recovered = byGuid;
        }
        if (!recovered && !levels.length) recovered = recoverIn(bare);
        refuseCaseTwins(projects(), recovered?.path ?? bare);
        const manyProjects = (path: string) => {
          const ids = projects().reverse().filter((l) => l.exists(path)).map((l) => l.id);
          return ids.length > 1 ? fail(`${path} is in more than one project (${ids.join(", ")}) and their load order is not known here; pass one of them as projectPath`) : undefined;
        };
        if (recovered) {
          if (!/\.et$/i.test(recovered.path)) return fail(`${recovered.path} is not a prefab (.et)`);
          const many = projects().some((l) => l.root === recovered!.layer?.root) && recovered.why !== "the file of that GUID" ? manyProjects(recovered.path) : undefined;
          if (many) return many;
          const leaf = recovered.layer ? recovered.layer.read(recovered.path)?.toString("utf-8") : readEtFile(recovered.path, { ...config, projectPath: "", extractedPath: "" });
          ({ levels, warnings } = walkChain(recovered.path, config, root, leaf ?? undefined));
          if (recovered.label === "extracted") recovered = { ...recovered, shadowed: [] };
        }
        const found = recovered;
        const spelled = !recovered && levels.length ? layers().reverse().map((l) => l.spelling(bare)).find(Boolean) ?? PakVirtualFS.get(config.gamePath)?.originalPath(bare) : undefined;
        const owner = !recovered && levels.length ? projects().find((l) => l.exists(bare))?.id : undefined;
        const shadowed = owner && inGame(bare) ? ["vanilla"] : [];
        if (spelled && spelled !== bare) {
          const many = manyProjects(spelled);
          if (many) return many;
          recovered = { path: spelled, label: owner ?? "", shadowed, why: "the same path in another case" };
        } else if (shadowed.length) also += `Also in vanilla: ${owner} loads after them, so this copy wins and theirs are shadowed\n`;

        const served = recovered?.path ?? bare;
        const fromGame = levels.length && (found ? !found.layer : !layers().some((l) => l.exists(served)));
        if (fromGame) also += (gameSource(config)?.others(served) ?? []).map((l) => `${l}\n`).join("");

        if (levels.length === 0) {
          return {
            content: [{
              type: "text",
              text: `Could not read prefab: ${inputPath}\n` +
                (warnings.length > 0 ? warnings.join("\n") : "File not found.") +
                (basePath ? nearestInGame(bare || inputPath, basePath, config.gamePath, layers()) : nearestInLayers(bare || inputPath, layers())),
            }],
            isError: true,
          };
        }

        return {
          content: [{
            type: "text",
            text: (recovered ? `${recoveredLine(inputPath, recovered)}\n` : "") + also + formatReport(levels, warnings, include_raw ?? false),
          }],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
      }
    }
  );
}
