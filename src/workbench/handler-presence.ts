import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "../formats/enfusion-text.js";
import type { ServedConnection } from "../utils/instances.js";
import { netstat } from "../utils/process.js";

export type HandlerEvidence = { project?: string; disk: "unknown" | "present" | "absent" };
export const UNKNOWN_HANDLERS: HandlerEvidence = { disk: "unknown" };

export const handlerProject = (path: string | undefined): string | undefined => {
  return path && /\.gproj$/i.test(path) && !/[:<>"|?*\p{Cc}]/u.test(path.slice(2)) &&
    path.slice(3).split(/[\\/]/).every((part) => !/[. ]$/.test(part)) ? path : undefined;
};

export const absentHandlers = (e: HandlerEvidence): string =>
  `EMCP handlers not loaded in this Workbench's project: ${e.project}. ` +
  "No standard EMCP bundle found in the startup project's Scripts/WorkbenchGame/EnfusionMCP folder; " +
  "runtime registration, including dependencies, was not verified. No request was sent.";

export const handlerEvidenceLine = (e: HandlerEvidence): string =>
  `Startup project (-gproj): ${e.project ?? "unknown"}\nEMCP handler evidence: ${
    e.disk === "present" ? "bundle files on disk; runtime registration not verified" : "unknown"}.`;

export async function netstatConnection(c: ServedConnection, read = netstat): Promise<string> {
  const rows = [];
  for (const [, local, port, remote, peerPort, pid] of (await read()).matchAll(
    /^[ \t]*TCP[ \t]+(\[[^\]\s]+\]|[^\s:]+):(\d+)[ \t]+(\[[^\]\s]+\]|[^\s:]+):(\d+)[ \t]+[^\r\n]+?[ \t]+(\d+)[ \t]*\r?$/gim,
  )) {
    if (+port !== c.port || +peerPort !== c.peerPort) continue;
    rows.push({ LocalAddress: local.replace(/^\[|\]$/g, ""), LocalPort: +port,
      RemoteAddress: remote.replace(/^\[|\]$/g, ""), RemotePort: +peerPort, OwningProcess: +pid });
  }
  return JSON.stringify(rows);
}

export function inspectHandlerDisk(project: string, cmd: string, handlerFolder: string): HandlerEvidence["disk"] {
  try {
    if (!lstatSync(project).isFile()) return "unknown";
    const dir = dirname(project);
    const projectFiles = readdirSync(dir, { withFileTypes: true });
    const scripts = projectFiles.find((f) => f.name.toLowerCase() === "scripts");
    if (scripts && !scripts.isDirectory()) return "unknown";
    const wb = scripts && readdirSync(join(dir, scripts.name), { withFileTypes: true }).find((f) => f.name.toLowerCase() === "workbenchgame");
    if (wb && !wb.isDirectory()) return "unknown";
    const files = wb ? readdirSync(join(dir, scripts!.name, wb.name), { withFileTypes: true }) : [];
    const bundle = files.find((f) => f.name.toLowerCase() === handlerFolder.toLowerCase());
    if (bundle && !bundle.isDirectory()) return "unknown";
    const entries = bundle ? readdirSync(join(dir, scripts!.name, wb!.name, bundle.name), { withFileTypes: true }) : [];
    if (entries.some((f) => f.isFile() && /^EMCP_WB_.*\.c$/i.test(f.name))) return "present";
    if (projectFiles.some((f) => /(?:\.pak$|^ServerData\.json$)/i.test(f.name)) ||
        /(?:^|\s)-(?:addons|config|loadBuiltData)(?=[=\s]|$)/i.test(cmd) ||
        entries.some((f) => !f.isFile())) return "unknown";
    const info = parse(readFileSync(project, "utf-8"));
    const deps = info.children.filter((n) => n.type.toLowerCase() === "dependencies");
    if (info.type !== "GameProject" || info.inheritance || deps.length !== 1 || deps[0].inheritance || deps[0].append ||
        deps[0].children.length || deps[0].properties.length || !deps[0].values.length ||
        deps[0].values.some((guid) => !/^[\da-f]{16}$/i.test(guid))) return "unknown";
    return "absent";
  } catch {
    return "unknown";
  }
}
