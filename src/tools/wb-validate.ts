import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { findGproj } from "../utils/game-paths.js";
import { readInfo } from "../pak/stack.js";
import { parse } from "../formats/enfusion-text.js";
import { metaPathFor } from "./wb-resources.js";
import { formatConnectionStatus } from "../workbench/status.js";

function loadedFolders(gproj: string, dirs: string[]): string[] {
  const read = (dir: string, file = findGproj(dir)) => {
    try {
      if (!file) throw new Error("no project file");
      const { guid, deps } = readInfo(file);
      return { dir, guid, needs: deps };
    } catch {
      return { dir, guid: "", needs: [] as string[] };
    }
  };
  const rest = dirs.map((d) => read(d));
  const loaded = [read(dirname(gproj), gproj)];
  for (const { needs } of loaded) loaded.push(...rest.filter((r) => r.guid && needs.includes(r.guid) && !loaded.some((l) => l.dir === r.dir) && rest.filter((x) => x.guid === r.guid).length === 1));
  return loaded.map((l) => l.dir);
}

function metaFolders(o: Awaited<ReturnType<WorkbenchClient["portOwnerInfo"]>>, path: string, defaultDir: string): { file?: string; looked: string[]; read: boolean } {
  const given = (o.addonsDir ?? "").split(",").map((d) => d.trim()).filter((d) => isAbsolute(d));
  const roots = o.gproj ? [...given, defaultDir] : given;
  const seen = new Set<string>();
  const dirs = [...(o.gproj && isAbsolute(o.gproj) ? [dirname(o.gproj)] : []), ...roots.flatMap((r) => {
    try {
      return readdirSync(r, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => join(r, e.name));
    } catch {
      return [];
    }
  })].filter((d) => {
    try {
      const real = realpathSync.native(d).toLowerCase();
      if (seen.has(real)) return false;
      seen.add(real);
      return true;
    } catch {
      return false;
    }
  });
  const guid = /^\{[0-9A-Fa-f]{16}\}/.exec(path)?.[0];
  const rel = metaPathFor(path.slice(guid?.length ?? 0)).slice(0, -".meta".length);
  const inside = !isAbsolute(rel) && !/[:]/.test(rel) && !rel.split(/[\\/]/).includes("..");
  const has = (d: string) => {
    if (!inside) return false;
    try {
      const file = join(d, `${rel}.meta`);
      return statSync(file).isFile() && (!guid || /^\s*Name\s+"(\{[0-9A-F]{16}\})/im.exec(readFileSync(file, "utf8"))?.[1].toUpperCase() === guid.toUpperCase());
    } catch {
      return false;
    }
  };
  const loaded = o.gproj && isAbsolute(o.gproj) ? loadedFolders(o.gproj, dirs) : [];
  const dir = (guid ? loaded : loaded.slice(0, 1)).find(has);
  return { file: dir && join(dir, rel), looked: [...(o.gproj ? [dirname(o.gproj)] : []), ...roots], read: dirs.length > 0 };
}

const hasImportConfiguration = (meta: string) => {
  try {
    return parse(readFileSync(meta, "utf8")).children.some((c) => c.type === "Configurations" && c.children.length > 0);
  } catch {
    return false;
  }
};

export function registerWbValidate(server: McpServer, client: WorkbenchClient): void {
  const refused = (why: string) => ({
    content: [{ type: "text" as const, text: `Refused: ${why} Nothing was sent.${formatConnectionStatus(client)}` }],
    isError: true,
  });
  server.registerTool(
    "wb_validate",
    {
      description:
        "Default action: texture. Check one registered texture with Workbench's own texture validator: it reports import settings changed from their preset and a file name whose suffix is no known texture type (_BCR, _NMO, ...). " +
        "Refused, with nothing sent, when the texture has no .meta file with an import configuration on disk in the addons the Workbench loaded (its -gproj folder and the project's dependencies under its -addonsDir folders, where a dependency found in two folders, the default addons folder included, does not count), or when those folders cannot be read: " +
        "the shipped validator then throws a Virtual machine exception, a modal dialog that blocks Workbench.",
      inputSchema: {
        action: actionArg(["texture"], "texture").describe("Validator to run"),
        path: z.string().describe("Resource path of the texture, e.g. 'Textures/MyTex_BCR.edds' or its source image; {GUID}path for a texture of another addon"),
      },
    },
    async ({ path }) => {
      try {
        if (!metaPathFor(path).toLowerCase().endsWith(".edds.meta")) return refused(`${path} is no texture; pass an .edds, .png, .tga, .tif, .tiff or .dds path.`);
        const o = await client.portOwnerInfo();
        const meta = metaFolders(o, path, client.defaultAddonsDir());
        if (!meta.read) return refused(`the addon folders of a Workbench on port ${client.port} could not be read, so the texture's file is not known. If none is running, start it with wb_launch. Tools do not start Workbench.`);
        if (!meta.file) {
          return refused(`no .meta file for ${path} in the addons the Workbench on port ${client.port} loaded (${meta.looked.join(", ")}). ` +
            (path.startsWith("{") ? "" : "Without its {GUID} a path is looked up in the open project only; give {GUID}path for a resource of another addon. ") +
            "The validator throws a Virtual machine exception on such a resource.");
        }
        if (!hasImportConfiguration(`${meta.file}.meta`)) {
          return refused(`${meta.file}.meta has no import configuration, so it is no imported texture. The validator throws a Virtual machine exception on it.`);
        }
        if (o.pid === undefined || o.created === undefined) {
          return refused(`the start time of the Workbench on port ${client.port} could not be read, so the request cannot be held to the process whose addons were checked.`);
        }
        const result = await client.call<{ reports?: unknown; severity?: unknown }>("TextureValidator", { texture_path: meta.file.replace(/\\/g, "/") },
          { timeout: 30_000, to: { pid: o.pid, created: o.created, refuse: () => undefined, owned: o.owned, deps: client.ownerProbe } });
        const { reports = [], severity = [] } = result ?? {};
        const empty = !!result && Object.keys(result).length === 0;
        if (!Array.isArray(reports) || !Array.isArray(severity) || reports.length !== severity.length || (!empty && !result?.reports)) throw new Error(`the reply is not one this tool knows, so nothing is said about the texture: ${JSON.stringify(result)}`);
        const counts = new Map<string, number>();
        reports.forEach((text, i) => {
          const line = `${text} (severity ${severity[i]})`;
          counts.set(line, (counts.get(line) ?? 0) + 1);
        });
        const lines = [`**Texture Validation: ${reports.length ? `${reports.length} report${reports.length > 1 ? "s" : ""}` : "passed, no reports"}**`, "", `- **File:** ${meta.file}`,
          ...[...counts].map(([line, n]) => `- ${line}${n > 1 ? `, ${n} times` : ""}`)];
        return { content: [{ type: "text" as const, text: lines.join("\n") + formatConnectionStatus(client) }] };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { content: [{ type: "text" as const, text: `Error validating texture "${path}": ${msg}${formatConnectionStatus(client)}` }], isError: true };
      }
    }
  );
}
