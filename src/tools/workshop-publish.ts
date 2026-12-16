import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { realpathSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, parse as parsePath, sep } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { getProperty, parse } from "../formats/enfusion-text.js";
import { CHANGE_NOTES_MAX } from "../release/workshop-rules.js";
import { findGproj } from "../utils/game-paths.js";
import { forbiddenRoot, validateFilename } from "../utils/safe-path.js";
import { resolveAddonsDirs } from "../workbench/cli.js";

const SWITCH = "ENFUSION_WORKSHOP_PUBLISH";
const windows = process.platform === "win32";
const isLocalPath = (path: string) =>
  typeof path === "string" && !/[\u0000-\u001f"<>|*?]/.test(path) &&
  (windows ? /^[A-Za-z]:[\\/][^:]*$/.test(path) : isAbsolute(path) && !path.startsWith("//")) &&
  (!windows || !path.split(/[\\/]/).some((s) => /[. ]$/.test(s) && s !== "." && s !== ".."));

function checkedPath(config: Config, key: string, raw: string, kind: "folder" | "file"): string {
  if (!isLocalPath(raw)) throw new Error(`${key} must be a fully qualified local path without ambiguous segments.`);
  let path: string;
  try {
    path = realpathSync.native(raw);
  } catch {
    throw new Error(`${key} does not exist or cannot be resolved.`);
  }
  if (!isLocalPath(path)) throw new Error(`${key} does not resolve to a fully qualified local path.`);
  const driveRoot = parsePath(path).root;
  if (forbiddenRoot(config, path) || (driveRoot !== path && forbiddenRoot(config, driveRoot))) {
    throw new Error(`${key} is in a protected or unreadable location.`);
  }
  let stat;
  try {
    stat = statSync(path);
  } catch {
    throw new Error(`${key} cannot be read.`);
  }
  if (!(kind === "folder" ? stat.isDirectory() : stat.isFile())) throw new Error(`${key} must be an existing ${kind}.`);
  return path;
}

const below = (base: string, path: string) => path !== base && path.startsWith(base.endsWith(sep) ? base : base + sep);

function selectProject(config: Config, projectPath?: string, modName?: string): string {
  let addon: string;
  if (projectPath !== undefined) {
    addon = checkedPath(config, "projectPath", projectPath, "folder");
  } else {
    const name = modName ?? config.defaultMod;
    if (!name) throw new Error("Specify modName or configure ENFUSION_DEFAULT_MOD.");
    try {
      validateFilename(name);
    } catch {
      throw new Error("modName must be a single addon folder name.");
    }
    const root = checkedPath(config, "configured project path", config.projectPath, "folder");
    addon = checkedPath(config, "selected addon", join(root, name), "folder");
    if (!below(root, addon)) throw new Error("The selected addon is outside the configured project folder.");
  }
  const found = findGproj(addon);
  if (!found) throw new Error("No .gproj found in the selected addon folder.");
  const gproj = checkedPath(config, ".gproj", found, "file");
  if (!below(addon, gproj) || !/\.gproj$/i.test(gproj)) throw new Error("The selected .gproj must resolve to a .gproj in the addon folder.");
  return gproj;
}

function projectGuid(gproj: string): string {
  let guid;
  try {
    const project = parse(readFileSync(gproj, "utf-8"));
    if (project.type !== "GameProject") throw new Error();
    guid = getProperty(project, "GUID");
  } catch {
    throw new Error("The selected .gproj cannot be read or is not a valid GameProject.");
  }
  if (typeof guid !== "string" || !/^[0-9a-f]{16}$/i.test(guid)) throw new Error("The .gproj GUID must be 16 hex digits.");
  return guid.toUpperCase();
}

export function registerWorkshopPublish(server: McpServer, config: Config): void {
  server.registerTool("workshop_publish", {
    description: `Preview the unverified Workshop update argument list and GUID-derived page link. Requires ${SWITCH}=1. ` +
      "Never starts Workbench, writes files or checks the Workshop. A confirmed update is refused. Acting lane rules apply.",
    inputSchema: {
      projectPath: z.string().optional().describe("Exact absolute addon folder containing the .gproj"),
      modName: z.string().optional().describe("One child folder under the project path. Defaults to ENFUSION_DEFAULT_MOD"),
      version: z.string().optional().describe("Version in x.y.z form"),
      changeNote: z.string().optional().describe("One-line change note without double quotes or a leading dash"),
      previewImage: z.string().optional().describe("Absolute path to an existing preview image file"),
      screenshotsDir: z.string().optional().describe("Absolute path to an existing screenshots folder"),
      publishDir: z.string().optional().describe("Absolute path to an existing output folder"),
      addonsDirs: z.array(z.string()).optional().describe("Existing search folders; defaults to ENFUSION_ADDONS_DIR"),
      timeoutSec: z.number().int().min(30).max(3600).default(600).describe("Accepted for compatibility; unused in preview"),
      dryRun: z.boolean().default(true),
      confirm: z.boolean().default(false),
    },
  }, ({ projectPath, modName, version, changeNote, previewImage, screenshotsDir, publishDir, addonsDirs, dryRun, confirm }) => {
    const refuse = (text: string) => ({ isError: true, content: [{ type: "text" as const, text: `Refused: ${text}` }] });
    if (process.env[SWITCH] !== "1") return refuse(`workshop_publish preview is off. Enable it with ${SWITCH}=1.`);
    if (dryRun === false && confirm === true) return refuse("Workshop updates are unavailable. Nothing was uploaded.");

    if (version !== undefined && (!/^\d+\.\d+\.\d+$/.test(version) || version.split(".").some((p) => Number(p) > 32000))) {
      return refuse("version must look like 1.2.3, with each part at most 32000.");
    }
    if (changeNote !== undefined && (!changeNote.trim() || changeNote.trimStart().startsWith("-") ||
        /[\u0000\r\n"\u2028\u2029]/.test(changeNote) || [...changeNote].length > CHANGE_NOTES_MAX)) {
      return refuse(`changeNote must be nonempty, one line without double quotes or a leading dash, and at most ${CHANGE_NOTES_MAX} characters.`);
    }

    try {
      const gproj = selectProject(config, projectPath, modName);
      const args = ["-gproj", gproj, "-publishAddon", "-noThrow"];
      if (version !== undefined) args.push("-publishAddonVersion", version);
      if (changeNote !== undefined) args.push("-publishAddonChangeNote", changeNote);
      if (previewImage !== undefined) args.push("-publishAddonPreviewImage", checkedPath(config, "previewImage", previewImage, "file"));
      if (screenshotsDir !== undefined) args.push("-publishAddonScreenshots", checkedPath(config, "screenshotsDir", screenshotsDir, "folder"));
      if (publishDir !== undefined) args.push("-publishAddonDir", checkedPath(config, "publishDir", publishDir, "folder"));
      const checked = resolveAddonsDirs(addonsDirs?.length ? addonsDirs : config.addonsDir ? config.addonsDir.split(",") : []);
      if ("error" in checked) return refuse("addonsDirs must contain existing absolute local folders without surrounding whitespace, quotes or commas.");
      if (checked.dirs.some((d) => !isLocalPath(d) || d !== d.trim() || d.includes(","))) {
        return refuse("A canonical addonsDirs entry cannot be represented in the preview.");
      }
      if (checked.dirs.length) args.push("-addonsDir", checked.dirs.join(","));
      const guid = projectGuid(gproj);
      return { content: [{ type: "text" as const, text: [
        "## Workshop update preview", "", "Nothing was uploaded. Workbench was not run.",
        "Unverified CLI argument vector (JSON):", JSON.stringify(args), "",
        `Workshop page (from GUID, existence not checked): https://reforger.armaplatform.com/workshop/${guid}`,
      ].join("\n") }] };
    } catch (e) {
      return refuse(e instanceof Error ? e.message : "The preview could not be prepared.");
    }
  });
}
