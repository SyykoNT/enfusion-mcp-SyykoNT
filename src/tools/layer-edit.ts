import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, win32 } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { parseAll } from "../formats/enfusion-text.js";
import { containsReal, findGproj, protectedAddonOf, resolveAddonDir, resolveWriteAddon } from "../utils/game-paths.js";
import { resolveGproj } from "../workbench/cli.js";
import { profileLiveWriteRefusal } from "../utils/lane-acting.js";
import "../utils/lane-process.js";
import { assertWritable, inHandlerFolder, validateFilename, validateProjectPath } from "../utils/safe-path.js";
import { address, describeEntity, editProperty, Layer, rotate } from "../world/layer-text.js";

const names = z.array(z.string().min(1)).min(1);
const schema = {
  projectPath: z.string().min(1).optional(),
  modName: z.string().min(1).optional(),
  files: names.describe("Addon-relative .layer paths"),
  action: z.enum(["read", "set", "add", "remove", "rotate"]),
  names: names.optional().describe("Read filter or rotate targets"),
  name: z.string().min(1).optional(),
  property: z.string().min(1).optional(),
  value: z.string().optional().describe("One Enfusion property value as source text; quote strings containing spaces"),
  file: z.string().min(1).optional().describe("A path from files, for adding a top-level element"),
  into: z.string().min(1).optional().describe("An existing group member, for adding a member to its group"),
  text: z.string().min(1).optional().describe("One complete layer element or group member block to append"),
  about: z.string().min(1).optional().describe('Pivot entity name or "x z"'),
  yaw: z.number().optional().describe("Degrees about the world Y axis"),
  apply: z.boolean().default(false),
  expectedSha256: z.record(z.string()).optional().describe("SHA-256 for every input file as returned by the dry run"),
};
const input = z.object(schema);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const identity = (path: string) => lstatSync(path, { bigint: true });
const same = (a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) => a.dev === b.dev && a.ino === b.ino;
const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });

function givenLayerPath(addon: string, file: string) {
  if (isAbsolute(file) || win32.isAbsolute(file)) throw new Error(`Expected an addon-relative path: ${file}`);
  for (const part of file.split(/[/\\]/)) validateFilename(part);
  if (!/\.layer$/i.test(file)) throw new Error(`Expected a .layer file: ${file}`);
  return validateProjectPath(addon, file);
}

function resolveLayer(addon: string, file: string) {
  const path = realpathSync.native(givenLayerPath(addon, file));
  if (!containsReal(addon, path, process.platform === "win32" ? win32 : posix)) throw new Error(`Path is outside the addon: ${file}`);
  if (!/\.layer$/i.test(path)) throw new Error(`Resolved path is not a .layer file: ${file}`);
  return path;
}

function snapshot(path: string) {
  const id = identity(path);
  if (!id.isFile() || realpathSync.native(path) !== path) throw new Error(`Not a regular layer file: ${path}`);
  const fd = openSync(path, "r");
  try {
    if (!same(id, fstatSync(fd, { bigint: true }))) throw new Error(`File changed: ${path}`);
    return { id, bytes: readFileSync(fd) };
  } finally { closeSync(fd); }
}

function replace(path: string, original: ReturnType<typeof snapshot>, bytes: Buffer) {
  const dir = dirname(path), parent = identity(dir);
  const verifyDir = () => {
    if (realpathSync.native(dir) !== dir || !same(parent, identity(dir))) throw new Error(`Parent changed: ${dir}`);
  };
  verifyDir();
  const temp = join(dir, `.layer-edit-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", Number(original.id.mode & 0o777n));
  let own: ReturnType<typeof identity> | undefined, renamed = false;
  try {
    try {
      own = fstatSync(fd, { bigint: true });
      writeFileSync(fd, bytes);
    } finally { closeSync(fd); }
    verifyDir();
    if (!same(own, identity(temp))) throw new Error(`Temp file changed: ${temp}`);
    const current = snapshot(path);
    if (!same(original.id, current.id) || !original.bytes.equals(current.bytes)) throw new Error(`File changed: ${path}`);
    verifyDir();
    renameSync(temp, path);
    renamed = true;
    return own;
  } finally {
    if (!renamed && own) {
      verifyDir();
      if (same(own, identity(temp))) unlinkSync(temp);
    }
  }
}

export function registerLayerEdit(server: McpServer, config: Config) {
  server.registerTool("layer_edit", {
    description: "Read or edit offline Enfusion .layer files without reformatting untouched bytes. Edits preview a diff and SHA-256 for each input. Apply requires those hashes and refuses a loaded addon or an unknown Workbench inventory. Replacements are atomic per file, not across files.",
    inputSchema: schema,
  }, args => runLayerEdit(config, args));
}

const gprojDir = (gproj: string | null) => (gproj ? dirname(gproj) : undefined);

export function runLayerEdit(config: Config, args: z.infer<typeof input>) {
  const { action, apply, files, name, names, property, value, text, file, into, about, yaw, expectedSha256 } = args;
  const states = files.map(file => ({ file, status: "unchanged", detail: undefined as string | undefined }));
  let failedFile: string | undefined;
  try {
    if (action === "read" && apply) throw new Error("apply is only for edits");
    const target = action === "read"
      ? { dir: args.projectPath ?? (args.modName && (gprojDir(resolveGproj(config, args.modName)) ?? resolveAddonDir(config.projectPath, args.modName))) }
      : resolveWriteAddon(config, args);
    if ("error" in target) throw new Error(target.error);
    if (!target.dir) throw new Error("Pass projectPath or modName of an addon");
    const addon = realpathSync.native(target.dir);
    if (!findGproj(addon)) throw new Error("Target is not an addon");
    const seen = new Set<string>(), ids = new Set<string>();
    const layers = files.map(file => {
      const path = resolveLayer(addon, file);
      if (seen.has(path)) throw new Error(`Duplicate layer path: ${file}`);
      seen.add(path);
      if (action !== "read" && (protectedAddonOf(config, path) || inHandlerFolder(path) || inHandlerFolder(join(addon, file)))) {
        throw new Error(`Refused protected layer: ${file}`);
      }
      const original = snapshot(path);
      const id = `${original.id.dev}:${original.id.ino}`;
      if (ids.has(id)) throw new Error(`Duplicate layer file identity: ${file}`);
      ids.add(id);
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(original.bytes);
      try { return { file, path, original, sha256: hash(original.bytes), layer: new Layer(file, text, original.bytes) }; }
      catch (error) { throw new Error(`${file}: ${message(error)}`); }
    });
    const entities = layers.flatMap(f => f.layer.entities);
    if (action === "read") {
      const matching = names ? entities.filter(e => e.name && names.includes(e.name)) : entities;
      return reply(JSON.stringify({ entities: matching.map(describeEntity), total: matching.length, truncated: false }));
    }
    const paths = layers.map(f => f.path);
    assertWritable(config, addon, ...paths);
    const gate = () => {
      const denied = profileLiveWriteRefusal(config, paths);
      if (denied !== undefined) throw new Error(denied);
      assertWritable(config, addon, ...paths);
    };
    if (apply) {
      gate();
      for (const f of layers) {
        if (!expectedSha256 || !Object.hasOwn(expectedSha256, f.file)) throw new Error(`Missing expected SHA-256 for ${f.file}`);
        if (f.sha256 !== expectedSha256[f.file]) throw new Error(`Stale SHA-256 for ${f.file}; run a new preview`);
      }
    }
    if (action === "rotate") {
      if (!names?.length || about === undefined || yaw === undefined) throw new Error("Rotate needs names, about and yaw");
      rotate(entities, names, about, yaw);
    } else if (action === "add" && (file !== undefined || into !== undefined || text !== undefined)) {
      if ((file === undefined) === (into === undefined) || !text || name !== undefined || property !== undefined || value !== undefined) {
        throw new Error("Add text with either file or into, without name, property or value");
      }
      const member = into === undefined ? undefined : address(entities, into);
      if (member && (!member.group || member.parent)) throw new Error(`${into} is not an addressable group member`);
      const given = file === undefined ? undefined : givenLayerPath(addon, file);
      const layer = member?.layer ?? layers.find(f => f.path === given || givenLayerPath(addon, f.file) === given)?.layer;
      if (!layer) throw new Error("file must be one of files");
      const source = member ? `$grp Member {\n${text}\n}` : text;
      const roots = parseAll(source);
      if (roots.length !== 1 || (member && (roots[0].values.length || roots[0].children.length !== 1 || !roots[0].children[0].id))) {
        throw new Error(member ? "Add text must contain exactly one named group member block" : "Add text must contain exactly one top-level element");
      }
      const added = new Layer(layer.file, source);
      if (member && !added.entities[0]?.name) throw new Error("Add text must contain a named group member");
      const used = new Set(entities.map(e => e.name));
      for (const { name, parent } of added.entities) {
        if (name === undefined || parent) continue;
        if (used.has(name)) throw new Error(`Entity name ${name} already exists`);
        used.add(name);
      }
      layer.append(text, member);
    } else {
      if (!name) throw new Error(`${action} needs a name`);
      const e = address(entities, name);
      if (e.parent) throw new Error(`${name} is nested inside ${e.parent.name ?? e.parent.class} and cannot be edited`);
      if (property === undefined && action === "remove") e.layer.remove(e);
      else if (property !== undefined) editProperty(e, action, property, value);
      else throw new Error(`${action} needs a property`);
    }
    const plan = layers.map(f => ({ ...f, ...f.layer.plan() }));
    const results = plan.map(({ file, sha256, diff, changedLines }) => ({ file, sha256, diff, changedLines }));
    if (!apply) return reply(JSON.stringify({ applied: false, files: results }));
    const replaced: { i: number; written: ReturnType<typeof snapshot> }[] = [];
    try {
      for (const [i, f] of plan.entries()) {
        failedFile = f.file;
        if (resolveLayer(addon, f.file) !== f.path) throw new Error("Path changed");
        if (f.bytes.equals(f.original.bytes)) {
          const current = snapshot(f.path);
          if (!same(f.original.id, current.id) || !current.bytes.equals(f.original.bytes)) throw new Error("Unchanged target changed during apply");
          continue;
        }
        gate();
        const id = replace(f.path, f.original, f.bytes);
        replaced.push({ i, written: { id, bytes: f.bytes } });
        const actual = snapshot(f.path);
        if (!same(id, actual.id) || !actual.bytes.equals(f.bytes)) throw new Error("Written bytes or identity differ from the plan");
        states[i].status = "written";
      }
    } catch (error) {
      for (const { i, written } of replaced.reverse()) {
        const f = plan[i];
        try {
          gate();
          const id = replace(f.path, written, f.original.bytes);
          const restored = snapshot(f.path);
          if (!same(id, restored.id) || !restored.bytes.equals(f.original.bytes)) throw new Error("Restored bytes or identity do not match");
          states[i].status = "restored";
        } catch (restoreError) {
          states[i].status = "still changed";
          states[i].detail = message(restoreError);
        }
      }
      for (const [i, f] of plan.entries()) {
        if (states[i].status !== "unchanged") continue;
        try {
          if (resolveLayer(addon, f.file) !== f.path) throw new Error("Path changed");
          const latest = snapshot(f.path);
          if (!same(latest.id, f.original.id) || !latest.bytes.equals(f.original.bytes)) {
            states[i].status = "still changed";
            states[i].detail = "not replaced by this call";
          }
        } catch (verifyError) {
          states[i].status = "unverified";
          states[i].detail = `not replaced by this call; ${message(verifyError)}`;
        }
      }
      throw error;
    }
    return reply(JSON.stringify({ applied: true, files: results.map((f, i) => ({ ...f, status: states[i].status })) }));
  } catch (error) {
    const status = states.every(f => f.status === "unchanged") ? "Nothing was written to the layer files." : "";
    return reply([
      `${failedFile ? `${failedFile}: ` : ""}${message(error)}.`,
      status,
      ...states.map(f => `${f.file}: ${f.status}${f.detail ? ` (${f.detail})` : ""}`),
    ].filter(Boolean).join("\n"), true);
  }
}
