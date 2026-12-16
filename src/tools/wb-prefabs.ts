import { existsSync, mkdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { dirname, posix, relative } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import type { Config } from "../config.js";
import { findGproj, protectedAddonOf, resolveWriteAddon } from "../utils/game-paths.js";
import { readGproj } from "../workbench/cli.js";
import { installedAddons, kindOf, makeLayer } from "../pak/stack.js";
import { stripGuid } from "../utils/prefab-ancestry.js";
import { danglingLink, forbiddenRoot, isContained, realPathOf, sameRealPath, validateProjectPath } from "../utils/safe-path.js";
import { WorkbenchError, type WorkbenchClient } from "../workbench/client.js";
import { formatConnectionStatus, ensureMode } from "../workbench/status.js";
import { ARRAY_ACTIONS, NO_READBACK, arrayInputError, arrayWireValue, arrayWriteNote, formatArrayReply } from "./wb-arrays.js";

const PREFAB_REF = /^\{([0-9A-Fa-f]{16})\}[^"{}\r\n]+\.et$/;

type Reply = { content: { type: "text"; text: string }[]; isError?: true };
const fail = (text: string): Reply => ({ content: [{ type: "text", text }], isError: true });

function addonEtFile(config: Config, args: { projectPath?: string; modName?: string }, rel: string, label: string, write = true): { file: string; dir: string } | { error: string } {
  if (!/[^\\/]\.et$/.test(rel)) return { error: `${label} must name a .et file relative to the addon root, e.g. 'Prefabs/Custom/MyEntity.et'.` };
  if (/^[\\/]|:|\p{C}/u.test(rel)) {
    return { error: `${label} "${rel}" must be relative to the addon root: no drive, leading slash, '$Addon:' prefix or control characters.` };
  }
  const target = resolveWriteAddon(config, args);
  if ("error" in target) return target;
  try {
    const file = validateProjectPath(target.dir, rel.replace(/\\/g, "/"));
    if (!isContained(realPathOf(target.dir), realPathOf(file))) return { error: `Refused: ${file} resolves outside the addon (a junction or link in the path).` };
    const root = write && forbiddenRoot(config, file);
    if (root) return { error: `Refused: ${file} is inside ${root} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS).` };
    const prot = protectedAddonOf(config, file);
    if (prot) return { error: `Refused: ${file} is inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS).` };
    return { file, dir: target.dir };
  } catch (e) {
    return { error: `${label} "${rel}": ${e instanceof Error ? e.message : String(e)}` };
  }
}

export function templateTarget(config: Config, args: { templatePath?: string; projectPath?: string; modName?: string }): { file: string } | { error: string } {
  const target = addonEtFile(config, args, args.templatePath ?? "", "templatePath");
  if ("error" in target) return target;
  for (const f of [target.file, `${target.file}.meta`]) {
    if (existsSync(f)) return { error: `Refused: ${f} already exists; wb_prefabs never overwrites.` };
    if (danglingLink(f)) return { error: `Refused: ${f} goes through a link that leads nowhere, so where a write would land is unknown.` };
    const root = forbiddenRoot(config, f);
    if (root) return { error: `Refused: ${f} is inside ${root} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS).` };
  }
  return { file: target.file };
}

const creating = new Set<string>();

export async function createPrefab(
  client: WorkbenchClient,
  config: Config,
  args: { action: "createTemplate" | "createChild"; entityName?: string; ancestor?: string; templatePath?: string; projectPath?: string; modName?: string }
): Promise<Reply> {
  const { action, entityName, ancestor } = args;
  if (action === "createTemplate" && !entityName) return fail("Error: `entityName` is required for createTemplate.");
  if (action === "createChild" && !PREFAB_REF.test(ancestor ?? "")) {
    return fail("Error: `ancestor` must be a prefab as {GUID}path ending in .et; take it from asset_search or the project files.");
  }
  const target = templateTarget(config, args);
  if ("error" in target) return fail(`Error: ${target.error}`);
  const { file } = target;
  const key = realPathOf(file).toLowerCase();
  if (creating.has(key)) {
    return fail(`Error: another call is creating ${file}, or an earlier one has an unknown outcome; check the file and its .meta, then use another file name, or restart the MCP server to use this one. Nothing was sent.`);
  }
  creating.add(key);
  let release = true;
  try {
    const modeErr = await ensureMode(client, "edit", action === "createTemplate" ? "create template" : "create child prefab");
    if (modeErr) return fail(modeErr + formatConnectionStatus(client));
    const again = templateTarget(config, args);
    if ("error" in again) return fail(`Error: ${again.error} Nothing was sent.`);
    if (again.file !== file || realPathOf(again.file).toLowerCase() !== key) return fail(`Error: ${file} now resolves elsewhere. Nothing was sent.`);
    const r = await createReserved(client, action, entityName, ancestor, file);
    release = !r.unknown;
    return r.reply;
  } finally {
    if (release) creating.delete(key);
  }
}

const unsent = (e: unknown) => e instanceof WorkbenchError && ["REFUSED", "HANDLERS_ABSENT", "CONNECTION_REFUSED"].includes(e.code);

async function createReserved(client: WorkbenchClient, action: "createTemplate" | "createChild", entityName: string | undefined, ancestor: string | undefined, file: string): Promise<{ reply: Reply; unknown?: true }> {
  const meta = `${file}.meta`;
  const made: string[] = [];
  for (let d = dirname(file); !existsSync(d); d = dirname(d)) made.push(d);
  const removeMade = () => {
    for (const d of made) {
      try {
        rmdirSync(d);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") break;
      }
    }
  };
  let answered = false;
  let sent = false;
  try {
    mkdirSync(dirname(file), { recursive: true });
    const templatePath = file.replace(/\\/g, "/");
    sent = true;
    const answer = await client.call<{ status?: unknown; message?: unknown }>("EMCP_WB_Prefabs", action === "createTemplate" ? { action, entityName, templatePath } : { action, ancestor, templatePath }, { tolerateErrorStatus: true });
    if (answer?.status === "error") {
      const present = [file, meta].filter((f) => existsSync(f));
      if (!present.length) removeMade();
      const left = present.length
        ? `Left ${present.join(" and ")} in place: an error reply does not show which call wrote it; check it and delete it by hand if it is not wanted.`
        : "Nothing was left on disk.";
      return { reply: fail(`Error with prefab operation (${action}): ${typeof answer.message === "string" ? answer.message : "no reason given"} ${left}${formatConnectionStatus(client)}`) };
    }
    if (answer?.status !== "ok") {
      return { reply: fail(
        `Error with prefab operation (${action}): Workbench answered with status ${typeof answer?.status === "string" ? answer.status : "missing"}, which does not say whether it ran the create, so nothing was removed. ` +
          `Check ${file} and its .meta before you retry.${formatConnectionStatus(client)}`
      ), unknown: true };
    }
    answered = true;
    for (const f of [file, meta]) if (!existsSync(f)) throw new Error(`Workbench answered ok, but ${f} is not on disk.`);
    const guid = /^\s*Name\s+"\{([0-9A-Fa-f]{16})\}/m.exec(readFileSync(meta, "utf8"))?.[1];
    if (!guid) throw new Error(`${meta} holds no Name "{GUID}path" line.`);
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    const wrote = /^[^{"]*:\s*"(\{[0-9A-Fa-f]{16}\}[^"]*)"/.exec(lines[0])?.[1];
    if (action === "createChild" && PREFAB_REF.exec(wrote ?? "")?.[1].toUpperCase() !== PREFAB_REF.exec(ancestor!)![1].toUpperCase()) {
      throw new Error(`the written file references ${wrote ?? "no ancestor"}, not the requested ${ancestor}.`);
    }
    const overrides = lines.slice(1).map((l) => l.trim()).filter((l) => l && l !== "}" && !/^ID\s+"/.test(l));
    return { reply: {
      content: [{
        type: "text",
        text:
          `**${action === "createTemplate" ? `Template Created**\n\n- **Entity:** ${entityName}` : "Child Prefab Created**\n"}\n` +
          `- **Path:** ${file}\n- **GUID:** {${guid}}\n- **Ancestor (read from the file):** ${wrote ?? "(none)"}` +
          (action === "createChild"
            ? `\n- **Overrides:** ${overrides.length ? overrides.join("; ") : "none"}` +
              "\n- **Note:** the World Editor may now show unsaved changes from the temporary entity this call placed and deleted; wb_save or discarding the world's changes clears them."
            : "") +
          formatConnectionStatus(client),
      }],
    } };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!sent) {
      removeMade();
      return { reply: fail(`Error with prefab operation (${action}): ${msg} Nothing was sent.${formatConnectionStatus(client)}`) };
    }
    if (e instanceof WorkbenchError || !answered) {
      if (unsent(e) && ![file, meta].some((f) => existsSync(f))) removeMade();
      const reply = fail(
        `Error with prefab operation (${action}): ${msg}\n${unsent(e) ? "Workbench did not run the create" : e instanceof WorkbenchError && e.code === "TIMEOUT" ? "Workbench may still finish the create" : "Whether Workbench ran the create is unknown"}, so nothing was removed. ` +
          `Check ${file} and its .meta before you retry.${formatConnectionStatus(client)}`
      );
      return unsent(e) && !answered ? { reply } : { reply, unknown: true };
    }
    const left = [file, meta].filter((f) => {
      try {
        rmSync(f, { force: true });
      } catch {
      }
      return existsSync(f);
    });
    removeMade();
    const cleanup = left.length ? `Could not remove ${left.join(" and ")}; delete it by hand.` : "Removed the files this call created.";
    return { reply: fail(`Error with prefab operation (${action}): ${msg} ${cleanup}${formatConnectionStatus(client)}`) };
  }
}

export function overridesComponent(text: string, cls: string): boolean {
  let depth = 0;
  let inComponents = false;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (inComponents && depth === 2 && t.split(/[\s{]/)[0] === cls && t.endsWith("{")) return true;
    if (depth === 1 && /^components\s*\{$/.test(t)) inComponents = true;
    for (const ch of t.replace(/"[^"]*"/g, "")) depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
    if (depth < 2) inComponents = false;
  }
  return false;
}

function changedLines(before: string, after: string): string[] {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return [...a.slice(head, a.length - tail).map((l) => `- ${l}`), ...b.slice(head, b.length - tail).map((l) => `+ ${l}`)];
}

function existingPrefab(config: Config, args: { prefabPath?: string; projectPath?: string; modName?: string }, action: string) {
  const target = addonEtFile(config, args, args.prefabPath ?? "", "prefabPath", action !== "listArrayItems");
  if ("error" in target) return target;
  const { file, dir } = target;
  const meta = `${file}.meta`;
  for (const f of [file, meta]) if (!existsSync(f)) return { error: `${f} does not exist; ${action} edits an existing prefab with its .meta.` };
  if (!isContained(realPathOf(dir), realPathOf(meta))) return { error: `Refused: ${meta} resolves outside the addon (a junction or link in the path).` };
  const guid = /^\s*Name\s+"\{([0-9A-Fa-f]{16})\}/m.exec(readFileSync(meta, "utf8"))?.[1];
  if (!guid) return { error: `${meta} holds no Name "{GUID}path" line.` };
  const resource = `{${guid}}${relative(dir, file).replace(/\\/g, "/")}`;
  return { file, dir, resource, before: readFileSync(file, "utf8") };
}

function saveTargetRefusal(config: Config, file: string | undefined, resource: string | undefined): string | null {
  if (!file) return `the prefab file of ${resource || "this entity"} could not be resolved on disk, so where the save would write is unknown. The handler scripts in Workbench may be older than this build; update them with wb_handlers.`;
  const root = forbiddenRoot(config, file);
  if (root) return `${file} is inside ${root} (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS).`;
  const prot = protectedAddonOf(config, file);
  return prot ? `${file} is inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS).` : null;
}

const notOverridden = (file: string, componentClass: string, again: string) =>
  `Error: ${file} does not override the ${componentClass} component, so its values come from the ancestor and a value set there is not saved in this file. ` +
  `The prefab must override the component first (for example change one of its values in the Workbench Prefab Edit and save), then call ${again} again. Nothing was changed.`;

function addonIdOf(dir: string, file: string): { id: string } | { error: string } {
  const gproj = findGproj(dir);
  if (!gproj) return { error: `Error: no .gproj found in ${dir}. Nothing was changed.` };
  const id = readGproj(gproj).id;
  return id ? { id } : { error: `Error: the addon's .gproj has no ID, so it cannot be proved that the loaded resource is ${file}.` };
}

async function loadedFile(client: WorkbenchClient, action: string, resource: string, addonId: string, file: string): Promise<{ file: string } | { error: string }> {
  let resolved: Record<string, unknown>;
  try {
    resolved = await client.call<Record<string, unknown>>("EMCP_WB_Prefabs", { action: "resolvePrefabFile", resource, addonId });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { error: `Error with prefab operation (${action}): could not tell which file Workbench reads for ${resource}: ${msg}\nNo mutation was sent.${formatConnectionStatus(client)}` };
  }
  const read = typeof resolved.file === "string" ? resolved.file : "";
  return read && sameRealPath(read, file)
    ? { file: read }
    : { error: `Error: Workbench reads ${resource} from ${read || "a file it did not name"}, not from ${file}, so the edit would not land in the named file. Nothing was changed.${formatConnectionStatus(client)}` };
}

async function arrayAction(
  client: WorkbenchClient,
  config: Config,
  args: { action: string; prefabPath?: string; componentClass?: string; propertyPath?: string; propertyKey?: string; value?: string; memberIndex?: number; projectPath?: string; modName?: string }
): Promise<Reply> {
  const { action, componentClass, propertyPath, propertyKey, value, memberIndex } = args;
  const write = action !== "listArrayItems";
  if (!/^\w+$/.test(componentClass ?? "")) return fail("Error: `componentClass` must be one component class name, e.g. 'SCR_Component'.");
  const inputError = arrayInputError({ action, propertyPath, propertyKey, value, memberIndex });
  if (inputError) return fail(`Error: ${inputError}`);
  const target = existingPrefab(config, args, action);
  if ("error" in target) return fail(`Error: ${target.error}`);
  const { file, dir, resource, before } = target;
  const addon = addonIdOf(dir, file);
  if ("error" in addon) return fail(addon.error);
  const addonId = addon.id;
  if (write && !overridesComponent(before, componentClass!)) return fail(notOverridden(file, componentClass!, action));
  const modeErr = await ensureMode(client, "edit", write ? "edit a prefab array" : "list a prefab array", true);
  if (modeErr) return fail(modeErr + (write ? "\nNo mutation was sent." : "") + formatConnectionStatus(client));
  if (write && client.state.mode === "no_world") {
    return fail("Prefab array edits need a world open in World Editor (any world) so each edit is an undo step; open one and retry. Nothing was changed." + formatConnectionStatus(client));
  }

  const disk = () => {
    const now = readFileSync(file, "utf8");
    return now === before ? `${file} is unchanged.` : `${file} changed on disk:\n${changedLines(before, now).join("\n")}`;
  };
  let expectedFile: string | undefined;
  if (write) {
    const loaded = await loadedFile(client, action, resource, addonId, file);
    if ("error" in loaded) return fail(loaded.error);
    expectedFile = loaded.file;
  }
  let result: Record<string, unknown>;
  try {
    result = await client.call<Record<string, unknown>>("EMCP_WB_Prefabs", {
      action, resource, addonId, componentClass, propertyPath: propertyPath ?? "", propertyKey, value: arrayWireValue(action, value), memberIndex: memberIndex ?? -1, ...(write ? { expectedFile } : {}),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(`Error with prefab operation (${action}): ${msg}${arrayWriteNote(action, e)}${write ? `\n${disk()}` : ""}${formatConnectionStatus(client)}`);
  }
  const text = formatArrayReply(action, `${resource} / ${componentClass}${propertyPath ? "." + propertyPath : ""}`, propertyKey!, result);
  if (!text) return fail(`Error: ${NO_READBACK}${write ? `\n${disk()}` : ""}${formatConnectionStatus(client)}`);
  if (!write) return { content: [{ type: "text", text: text + formatConnectionStatus(client) }] };
  const after = readFileSync(file, "utf8");
  if (after === before) {
    return fail(`Error: Workbench answered that it saved ${resource}, but ${file} did not change on disk (the array may already be this in the file).\n${text}${formatConnectionStatus(client)}`);
  }
  return {
    content: [{
      type: "text",
      text: `${text}\n- **Path:** ${file}\n- **Changed lines on disk:**\n\`\`\`\n${changedLines(before, after).join("\n")}\n\`\`\`${formatConnectionStatus(client)}`,
    }],
  };
}

async function setValue(
  client: WorkbenchClient,
  config: Config,
  args: { prefabPath?: string; componentClass?: string; propertyKey?: string; value?: string; projectPath?: string; modName?: string }
): Promise<Reply> {
  const { componentClass, propertyKey, value } = args;
  if (!/^\w+$/.test(propertyKey ?? "")) return fail("Error: `propertyKey` must be one property name, e.g. 'coords' or 'Mass'.");
  if (componentClass && !/^\w+$/.test(componentClass)) return fail("Error: `componentClass` must be one component class name, e.g. 'RigidBody'.");
  if (value === undefined) return fail("Error: `value` is required for setValue.");
  const target = existingPrefab(config, args, "setValue");
  if ("error" in target) return fail(`Error: ${target.error}`);
  const { file, dir, resource, before } = target;
  const addon = addonIdOf(dir, file);
  if ("error" in addon) return fail(addon.error);
  if (componentClass && !overridesComponent(before, componentClass)) return fail(notOverridden(file, componentClass, "setValue"));
  const modeErr = await ensureMode(client, "edit", "set a prefab value", true);
  if (modeErr) return fail(modeErr + formatConnectionStatus(client));
  const loaded = await loadedFile(client, "setValue", resource, addon.id, file);
  if ("error" in loaded) return fail(loaded.error);

  const property = componentClass ? `${componentClass}.${propertyKey}` : propertyKey!;
  let result: Record<string, unknown>;
  try {
    result = await client.call<Record<string, unknown>>("EMCP_WB_Prefabs", { action: "setValue", resource, componentClass: componentClass || "", propertyKey, value });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof WorkbenchError && e.code === "TIMEOUT") {
      return fail(`Error with prefab operation (setValue): ${msg}\nWorkbench may still save the prefab. Check ${file} before you retry.${formatConnectionStatus(client)}`);
    }
    const now = readFileSync(file, "utf8");
    const disk = now === before ? `${file} is unchanged.` : `${file} changed on disk anyway:\n${changedLines(before, now).join("\n")}`;
    return fail(`Error with prefab operation (setValue): ${msg}\n${disk}${formatConnectionStatus(client)}`);
  }
  const after = readFileSync(file, "utf8");
  if (after === before) {
    return fail(
      `Error: Workbench answered that it saved ${resource}, but ${file} did not change on disk (the value may already be set to this in the file). ` +
        `Read back after reload: ${String(result.newValue ?? "(none)")}.${formatConnectionStatus(client)}`
    );
  }
  return {
    content: [{
      type: "text",
      text:
        `**Prefab Value Set**\n\n- **Path:** ${file}\n- **Resource:** ${resource}\n- **Property:** ${property}\n` +
        `- **Old value:** ${String(result.oldValue ?? "")}\n- **New value (read back after reload):** ${String(result.newValue ?? "")}\n` +
        `- **Changed lines on disk:**\n\`\`\`\n${changedLines(before, after).join("\n")}\n\`\`\`` +
        formatConnectionStatus(client),
    }],
  };
}

export function locateRequest(searchPath: string) {
  const input = searchPath.trim();
  if (/\p{C}/u.test(input) || /^[\\/]{2}/.test(input)) return undefined;
  const [, prefix = "", rest] = /^(\$[^:/\\]*:|[A-Za-z]:)?([\s\S]*)$/.exec(input)!;
  if (prefix && !prefix.startsWith("$")) return undefined;
  const segs = rest.replace(/\\/g, "/").split("/").map((x) => x.trim()).filter((x) => x && x !== ".");
  const addon = prefix.startsWith("$") ? prefix.slice(1, -1).trim() : undefined;
  if (!segs.length || segs.some((x) => /^[.\s]+$|:/.test(x)) || (addon !== undefined && /^[.\s]*$/.test(addon)) || (addon === undefined && segs.length < 2)) return undefined;
  return {
    selectedProject: addon || "ArmaReforger",
    projectPath: prefix + segs[0],
    selectedFolder: prefix + segs.join("/"),
  };
}

function badAddonNote(searchPath: string): string {
  const name = /^\s*\$([^:/]*):/.exec(searchPath)?.[1];
  return name !== undefined && (/^[.\s]*$/.test(name) || name.includes("\\")) ? ` The addon name "${name}" must be a plain name: not blank, only dots, or containing a backslash.` : "";
}

export function registerWbPrefabs(server: McpServer, client: WorkbenchClient, config: Config): void {
  server.registerTool(
    "wb_prefabs",
    {
      description:
        "Default action: locate. Prefab operations in the Workbench. Create entity templates, create a child prefab of an ancestor, set one value in a prefab file, save prefab changes, look up prefab GUIDs, or locate prefabs by path. createTemplate, createChild and save only work in edit mode. createTemplate and createChild write a new .et (never overwrite) into the addon named by projectPath or modName and reply with its path, its GUID and the ancestor read back from the file. setValue sets one property of an existing .et (prefabPath) in that addon, on the root or on a component the file already overrides (componentClass), saves it in place and replies with the old value, the value read back after a reload and the lines that changed on disk; it needs no world and is refused in play mode. Supported types: number, integer or enum name, boolean, string, resource name, vector ('x y z'). listArrayItems, addArrayItem, removeArrayItem and setArray work on an array of a component (componentClass, with an optional nested propertyPath below it) of an existing .et; setArray is for value arrays only; writes need a world open in World Editor so each is an undo step, refuse a component the file does not override, strings with a comma, empty strings and removing an object array item that comes from an ancestor prefab, and reply with the array read back, the counts and the changed lines on disk. locate lists the .et files under one folder (never a whole data root) and Workbench asks for Script Authorization (FileIO.FindFiles) before it answers.",
      inputSchema: {
        action: actionArg(["createTemplate", "createChild", "setValue", "listArrayItems", "addArrayItem", "removeArrayItem", "setArray", "save", "getGuid", "locate", "getAncestor"], "locate")
          .describe(
            "Action: createTemplate (create .et from entity), createChild (new .et that inherits from `ancestor`, with no overrides), setValue (set one property of an existing .et and save it in place), listArrayItems/addArrayItem/removeArrayItem/setArray (the arrays of a component of an existing .et), save (save prefab changes), getGuid (GUID of a prefab path in every installed addon and project; needs no Workbench), locate (find prefabs in path), getAncestor (get the ancestor prefab path of a scene entity)"
          ),
        entityName: z
          .string()
          .optional()
          .describe("Entity name (required for createTemplate and save)"),
        templatePath: z
          .string()
          .optional()
          .describe("createTemplate, createChild: new .et path relative to the target addon root (e.g., 'Prefabs/Custom/MyEntity.et'); getGuid: prefab path, optionally as $Addon:path"),
        projectPath: z.string().optional().describe("createTemplate, createChild, setValue and the array actions: target addon root folder (wins over modName)"),
        modName: z.string().optional().describe("createTemplate, createChild, setValue and the array actions: target addon folder name under the project path or ENFUSION_ADDONS_DIR"),
        ancestor: z.string().optional().describe("createChild: the ancestor prefab as {GUID}path, from asset_search or the project files"),
        prefabPath: z.string().optional().describe("setValue and the array actions: existing .et path relative to the target addon root (e.g., 'Prefabs/Custom/MyEntity.et'), with its .meta"),
        componentClass: z.string().optional().describe("setValue: component class (e.g., 'RigidBody'); the first component of that class, which the .et must already override. Omit for a root property. Array actions: required, exactly one component of that class"),
        propertyPath: z.string().optional().describe("Array actions: nested objects below the component, e.g. 'm_aObjs[2]'. Omit when the array is on the component"),
        memberIndex: z.number().default(-1).describe("addArrayItem: insert position 0 to count, -1 = append. removeArrayItem: 0-based item to remove"),
        propertyKey: z.string().optional().describe("setValue: property name (e.g., 'coords', 'Mass'); array actions: the array property name"),
        value: z.string().optional().describe("setValue: new value as text: '42.5', '3', an enum name, 'true', a string, a {GUID}path, or 'x y z' for a vector. addArrayItem: one JSON item, or the class name for an object array. setArray: the whole array as JSON, e.g. [\"a\",\"b\"] or [[0,1,0]]"),
        searchPath: z
          .string()
          .optional()
          .describe("Folder for locate, at least two levels deep, e.g. 'Prefabs/Weapons/Rifles/AK74'. A data root (empty, '/', '.') or a single top-level folder ('Prefabs') is refused"),
      },
    },
    async ({ action, entityName, templatePath, searchPath, projectPath, modName, ancestor, prefabPath, componentClass, propertyPath, propertyKey, value, memberIndex }) => {
      if (action === "createTemplate" || action === "createChild") {
        return createPrefab(client, config, { action, entityName, ancestor, templatePath, projectPath, modName });
      }
      if (action === "setValue") return setValue(client, config, { prefabPath, componentClass, propertyKey, value, projectPath, modName });
      if (ARRAY_ACTIONS.includes(action)) {
        return arrayAction(client, config, { action, prefabPath, componentClass, propertyPath, propertyKey, value, memberIndex, projectPath, modName });
      }
      if (action === "save") {
        const modeErr = await ensureMode(client, "edit", "save prefab");
        if (modeErr) {
          return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
        }
      }
      try {
        if (action === "getGuid") {
          if (!templatePath && !searchPath) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "Error: Provide `templatePath` (prefab resource path) for getGuid.",
                },
              ],
              isError: true,
            };
          }

          const asked = (templatePath || searchPath)!;
          const [, addon, rest = ""] = /^(?:\$([^:/\\]+):)?(.+)$/s.exec(asked.trim()) ?? [];
          const given = /^\{([0-9A-Fa-f]{16})\}/.exec(rest)?.[1].toUpperCase();
          const path = posix.normalize(stripGuid(rest).replace(/\\/g, "/"));
          const hits = [...installedAddons(config).values()]
            .filter((a) => !addon || a.id.toLowerCase() === addon.toLowerCase())
            .flatMap((a) => [a, ...a.shadowed.map((dir) => ({ ...a, dir, source: kindOf(dir, "loose") }))])
            .map(makeLayer)
            .flatMap((l) => {
              const guid = l.guidOf(path);
              if (!guid || !l.exists(path)) return [];
              return [`- {${guid}}${l.spelling(path) ?? path} (${l.id}, ${l.root})${given && given !== guid ? `: not the GUID you gave, {${given}}` : ""}`];
            });
          if (!hits.length) return fail(`**No GUID for ${asked}:** no installed addon or project has that file with a GUID. Find the path with asset_search.`);
          return { content: [{ type: "text" as const, text: `**Prefab GUID** (read from the addon files)\n\n${hits.join("\n")}` }] };
        }

        if (action === "locate") {
          if (!searchPath) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: "Error: Provide `searchPath` for the locate action.",
                },
              ],
              isError: true,
            };
          }

          const request = locateRequest(searchPath);
          if (!request) {
            return {
              content: [{ type: "text" as const, text: `Error: \`searchPath\` "${searchPath}" is empty, a whole data root, a single top-level folder, a drive or network path, or contains control or invisible characters; locate needs a virtual game folder such as 'Prefabs/Weapons/Rifles'.${badAddonNote(searchPath)}` }],
              isError: true,
            };
          }

          const result = await client.call<Record<string, unknown>>("LocatePrefabsFromPath", request);

          if (String(result.status).toLowerCase() === "error") {
            return {
              content: [{ type: "text" as const, text: `Error locating prefabs in ${searchPath}: ${result.message || "(no message)"}${formatConnectionStatus(client)}` }],
              isError: true,
            };
          }

          const prefabs = Array.isArray(result.prefabsPaths) ? result.prefabsPaths : [];
          if (prefabs.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `**No prefabs found** in: ${searchPath}${formatConnectionStatus(client)}`,
                },
              ],
            };
          }

          const lines = [`**Prefabs in ${searchPath}** (${prefabs.length})\n`];
          for (const p of prefabs) {
            if (typeof p === "string") {
              lines.push(`- ${p}`);
            } else {
              const pObj = p as Record<string, unknown>;
              lines.push(`- ${pObj.path || pObj.name || JSON.stringify(pObj)}`);
            }
          }
          return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
        }

        if (action === "getAncestor") {
          if (!entityName) {
            return { content: [{ type: "text" as const, text: "Error: `entityName` is required for getAncestor." }], isError: true };
          }
          const result = await client.call<{ status: string; ancestorPath?: string; message?: string }>(
            "EMCP_WB_Prefabs", { action: "getAncestor", entityName }
          );
          return {
            content: [{
              type: "text" as const,
              text: `**Ancestor Prefab**\n\n- **Entity:** ${entityName}\n- **Ancestor:** ${result.ancestorPath || "(none)"}`,
            }],
          };
        }

        if (!entityName) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Error: \`entityName\` is required for the "${action}" action.`,
              },
            ],
            isError: true,
          };
        }

        const owner = await client.call<{ ancestorPath?: string; ancestorFile?: string }>("EMCP_WB_Prefabs", { action: "getAncestor", entityName });
        const refusal = saveTargetRefusal(config, owner.ancestorFile, owner.ancestorPath);
        if (refusal) return fail(`Error: ${refusal} Nothing was saved.${formatConnectionStatus(client)}`);

        const result = await client.call<Record<string, unknown>>("EMCP_WB_Prefabs", { action, entityName, ancestor: owner.ancestorPath });

        return {
          content: [
            {
              type: "text" as const,
              text: `**Prefab Saved**\n\n- **Entity:** ${entityName}${result.message ? `\n- **Note:** ${result.message}` : ""}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error with prefab operation (${action}): ${msg}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
