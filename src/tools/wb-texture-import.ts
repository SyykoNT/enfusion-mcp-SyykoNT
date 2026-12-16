import { closeSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { fullyQualified } from "../http/profiles.js";
import { resourceName } from "../pak/rdb.js";
import { resolveWriteAddon } from "../utils/game-paths.js";
import { linkOnPath } from "../utils/instances.js";
import { assertWritable, sameRealPath } from "../utils/safe-path.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { ensureMode } from "../workbench/status.js";
import { metaPathFor, registerResource } from "./wb-resources.js";

const platforms = ["PC", "XBOX_ONE", "XBOX_SERIES", "PS4", "PS5", "HEADLESS"];
const presets = {
  ui: "TextureUI", color: "TextureColorMap", normal: "TextureNType", normalmap: "TextureNormalMap",
  mask: "TextureMask", mask2: "TextureMask2", unspecified: "TextureUnspecified",
};
type Preset = keyof typeof presets;
const colorSpaces = ["none", "toSrgb", "toLinear"] as const;
const handler = "EMCP_WB_TextureImport";
const guidOf = (name: string) => /^\{[0-9a-f]{16}\}/i.exec(name)?.[0].toUpperCase();
const entry = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const detail = (e: unknown) => e instanceof Error ? e.message : String(e);
const snapshot = z.object({
  resourceId: z.string().refine((s) => guidOf(s) !== undefined),
  configurations: z.array(z.object({
    name: z.string(), className: z.string(), ancestor: z.string(),
    generateMips: z.union([z.literal(-1), z.literal(0), z.literal(1), z.boolean()]).transform(Number),
    colorSpace: z.union([z.literal(-1), z.literal(0), z.literal(1), z.literal(2)]),
  })),
});
type Snapshot = z.infer<typeof snapshot>;

function checkedSnapshot(value: Record<string, unknown>, action: string): Snapshot {
  if (value?.status !== "ok") throw new Error(`${action}: ${value?.message ?? "unexpected handler status"}`);
  const parsed = snapshot.safeParse(value);
  if (!parsed.success) throw new Error(`${action}: malformed handler reply (${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}).`);
  return parsed.data;
}

function verify(s: Snapshot, ancestors: string[], guid: string, mips: number, colorSpace: number): void {
  const names = s.configurations.map((row) => row.name);
  if (names.length !== platforms.length || platforms.some((p) => !names.includes(p))) {
    throw new Error(`Expected configurations ${platforms.join(", ")}; found ${names.join(", ") || "none"}.`);
  }
  for (const row of s.configurations) {
    const expected = ancestors[platforms.indexOf(row.name)];
    if (guidOf(row.ancestor) !== guidOf(expected)) throw new Error(`${row.name}: expected ${expected}; found ${row.ancestor || "no ancestor"}.`);
    if (mips !== -1 && row.generateMips !== mips) throw new Error(`${row.name}: expected GenerateMips ${mips}; found ${row.generateMips}.`);
    if (colorSpace !== -1 && row.colorSpace !== colorSpace) throw new Error(`${row.name}: expected ColorSpace ${colorSpace}; found ${row.colorSpace}.`);
  }
  if (guidOf(s.resourceId) !== guid) throw new Error(`Expected resource GUID ${guid}; found ${s.resourceId}.`);
}

export function registerWbTextureImport(server: McpServer, client: WorkbenchClient, config: Config): void {
  server.registerTool("wb_texture_import", {
    description: "Import an image into a named addon as .edds using a base-game texture preset. Requires an owned local Workbench in edit mode or with only the project open. Reimport keeps the resource GUID and returns the previous meta.",
    inputSchema: {
      path: z.string().describe("Absolute path of a PNG, TGA, TIF, TIFF or DDS source image."),
      projectPath: z.string().optional().describe("Absolute addon root (the folder with its .gproj)."),
      modName: z.string().optional().describe("Addon folder under the projects folder or ENFUSION_ADDONS_DIR, instead of projectPath."),
      preset: z.enum(Object.keys(presets) as [Preset, ...Preset[]]),
      reimport: z.boolean().default(false),
      mips: z.boolean().optional(),
      colorSpace: z.enum(colorSpaces).optional(),
    },
  }, async ({ path, projectPath, modName, preset, reimport, mips, colorSpace }) => {
    const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
    const error = (why: string) => ({ ...reply(`**Not imported: ${path}**\n\n${why}`), isError: true });
    const refuse = (why: string) => error(`${why} Nothing was sent to Workbench.`);
    const meta = metaPathFor(path);
    if (meta === `${path}.meta`) return refuse("Expected a PNG, TGA, TIF, TIFF or DDS image.");
    if (!isAbsolute(path) || /^[\\/]{2}/.test(path) ||
        (process.platform === "win32" && (!/^[a-z]:[\\/]/i.test(path) || /[:\x00-\x1f]/.test(path.slice(2))))) {
      return refuse("Expected an absolute path, not a relative, UNC or device path.");
    }

    const edds = meta.slice(0, -".meta".length);
    let gproj: string;
    let addonDir: string;
    let oldMeta: string | undefined;
    let ancestors: string[];
    let oldMtime: number | undefined;
    try {
      const addon = resolveWriteAddon(config, { projectPath, modName });
      if ("error" in addon) return refuse(addon.error);
      gproj = addon.gproj;
      addonDir = addon.dir;
      const rel = relative(addon.dir, path);
      if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return refuse(`The image is outside the addon ${addon.dir}.`);
      const source = entry(path);
      if (!source) return refuse("The image does not exist.");
      const link = source.isSymbolicLink() ? path : linkOnPath(dirname(path));
      if (link) return refuse(`${link} is a junction or symbolic link.`);
      if (!source.isFile()) return refuse("The image is not a regular file.");
      assertWritable(config, addon.dir, meta, edds);
      const existingMeta = entry(meta);
      const sourceMeta = entry(`${path}.meta`);
      if (!reimport && (existingMeta || sourceMeta)) return refuse(`A meta already exists at ${existingMeta ? meta : `${path}.meta`}; another source may own it. Use reimport only for the registered source.`);
      if (reimport && !existingMeta) return refuse(`No image meta exists at ${meta}.`);
      if (reimport) {
        const sibling = readdirSync(dirname(path)).find((name) => {
          const siblingMeta = metaPathFor(name);
          return siblingMeta !== `${name}.meta` &&
            name.toLowerCase() !== basename(path).toLowerCase() &&
            siblingMeta.toLowerCase() === basename(meta).toLowerCase();
        });
        if (sibling) return refuse(`${path} and ${join(dirname(path), sibling)} share ${meta}; cannot tell which source owns it.`);
      }
      const output = entry(edds);
      if (!reimport && output) return refuse(`${edds} already exists.`);
      for (const [file, info] of [[meta, existingMeta], [edds, output]] as const) {
        if (info && (!info.isFile() || info.nlink !== 1)) return refuse(`${file} is not an unlinked regular file.`);
      }
      oldMtime = output?.mtimeMs;
      const paths = platforms.map((p) => `Configs/System/ResourceTypes/${p}/${presets[preset]}.conf`);
      const found = paths.map((file) => resourceName(config.gamePath, file));
      const missing = paths.filter((_, i) => found[i] === null);
      if (missing.length) return refuse(`Preset files not found in the base game: ${missing.join(", ")}.`);
      ancestors = found as string[];
      if (reimport) oldMeta = readFileSync(meta, "utf-8");
    } catch (e) {
      return refuse(detail(e));
    }

    const owner = await client.portOwnerInfo();
    if (owner.owned !== true) {
      const d = owner.none ? await client.blockingDialog(true) : undefined;
      if (d) return refuse(`Workbench does not listen yet: ${d.text}`);
      const why = owner.why ? `is not owned: ${owner.why}` :
        owner.owned === false ? "is not owned (started outside this MCP)" :
        owner.unknown ? `ownership is unknown (${owner.unknown})` :
        owner.none ? "has no listener (none)" : "ownership cannot be checked here (non-local host or not Windows)";
      return refuse(`Workbench ${why}.`);
    }
    if (!owner.gproj || !fullyQualified(owner.gproj) || !/\.gproj$/i.test(owner.gproj)) {
      return refuse("Owned Workbench did not report an absolute .gproj path.");
    }
    const unverified = "Could not verify the owned Workbench's project as a readable .gproj file.";
    try {
      const loaded = realpathSync.native(owner.gproj);
      const target = realpathSync.native(gproj);
      if (!statSync(loaded).isFile() || !statSync(target).isFile()) return refuse(unverified);
      if (!sameRealPath(owner.gproj, gproj) || loaded !== target) {
        return refuse(`Owned Workbench's project is ${owner.gproj}, not the target project ${gproj}.`);
      }
      closeSync(openSync(target, "r"));
    } catch {
      return refuse(unverified);
    }

    let written = "";
    try {
      let guid: string | undefined;
      if (oldMeta !== undefined) {
        const modeError = await ensureMode(client, "edit", "reimport texture", true);
        if (modeError) return error(modeError);
        guid = /^\s*Name\s+"(\{[0-9a-f]{16}\})/im.exec(oldMeta)?.[1].toUpperCase();
      } else {
        written = `If registration wrote ${meta}, it was not undone.`;
        const registered = await registerResource(client, config, path, false, addonDir);
        if ("error" in registered) return registered.kind === "refused" ? refuse(registered.error) :
          error(registered.kind === "mode" ? registered.error : `${registered.error}\n\n${written}`);
        written = `Workbench registered ${meta}; nothing was undone.`;
        guid = registered.guid?.toUpperCase();
      }
      if (!guid) throw new Error(`No resource GUID in the Name line of ${meta}.`);
      const read = async () => checkedSnapshot(await client.call<Record<string, unknown>>(handler, { action: "read", path }), "read");
      const before = await read();
      if (guidOf(before.resourceId) !== guid) throw new Error(`Expected resource GUID ${guid}; Workbench read ${before.resourceId}.`);
      const generateMips = mips === undefined ? -1 : Number(mips);
      const space = colorSpace === undefined ? -1 : colorSpaces.indexOf(colorSpace);
      const beforeSet = written;
      written = `${beforeSet ? `${beforeSet} ` : ""}Workbench may have updated ${meta}; nothing was undone.`;
      const started = Date.now();
      const set = await client.call<Record<string, unknown>>(handler, { action: "set", path, platforms, ancestors, mips: generateMips, colorSpace: space });
      if (set?.status === "refused") written = beforeSet;
      if (set?.status === "ok") written = `Workbench saved ${meta}; nothing was undone.`;
      verify(checkedSnapshot(set, "set"), ancestors, guid, generateMips, space);

      const deadline = Date.now() + 60_000;
      let nextDialogs = Date.now() + 1000;
      written += ` The rebuild may have written ${edds}; it was not undone.`;
      const rebuild = await client.call<Record<string, unknown>>("EMCP_WB_Resources", { action: "rebuild", path });
      if (rebuild?.status !== "ok") throw new Error(`rebuild: ${rebuild?.message ?? "unexpected handler status"}`);
      for (;;) {
        const file = entry(edds);
        if (file?.isFile() && file.nlink === 1 && file.mtimeMs >= started && (oldMtime === undefined || file.mtimeMs > oldMtime)) break;
        const d = Date.now() >= nextDialogs ? await client.blockingDialog() : undefined;
        if (d) throw new Error(`A dialog blocks Workbench.\n${d.text}`);
        if (Date.now() >= nextDialogs) nextDialogs = Date.now() + 1000;
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`No fresh ${edds} within 60 s of the rebuild request.`);
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(250, left)));
      }
      const after = await read();
      verify(after, ancestors, guid, generateMips, space);
      const lines = [
        `**${reimport ? "Reimported" : "Imported"}: ${path}**`, "",
        `GUID: ${guid}`, `Meta: ${meta}`, `EDDS: ${edds}`, `Requested preset: ${preset}`,
        ...after.configurations.map((row) => `${row.name}: ${row.ancestor}${mips === undefined ? "" : `; GenerateMips: ${Boolean(row.generateMips)}`}${colorSpace === undefined || row.colorSpace === -1 ? "" : `; ColorSpace: ${colorSpaces[row.colorSpace]}`}`),
      ];
      const previous = before.configurations.filter((row) => reimport || guidOf(row.ancestor) !== guidOf(ancestors[platforms.indexOf(row.name)] ?? ""));
      if (previous.length) lines.push(`${reimport ? "Previous preset" : "Workbench's own pick"}: ${previous.map((row) => `${row.name}: ${row.ancestor || "none"}`).join("; ")}`);
      if (oldMeta !== undefined) lines.push("", "Previous meta:", "```", oldMeta, "```");
      return reply(lines.join("\n"));
    } catch (e) {
      return error(`${detail(e)}${written ? `\n\n${written}` : ""}`);
    }
  });
}
