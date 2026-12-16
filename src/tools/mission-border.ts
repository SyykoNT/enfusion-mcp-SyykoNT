import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { borderKeyPoints, borderPages } from "../coalition/border-page.js";
import {
  BORDER_PREVIEW_LIMIT, BORDER_PREVIEW_TITLE, checkBorder, decimal, emptyScan, errorText, fixBorder,
  lobbyDrift, LOBBY_BORDER_BLOB, MAX_POINTS, readLobbyBorder, relativeBorderPath, renderBorder,
  scaled, scanBorderSource, type Point,
} from "../coalition/game-border.js";
import { makeLayer } from "../pak/stack.js";
import {
  cloneCopy, CRF_GUID, CRF_MARKER, CRF_PATH_HELP, guideProjectsDir, LOBBY_GUID, LOBBY_PATH_HELP,
  pathInside, SOURCE_HELP, type CoalitionCopy,
} from "../utils/coalition-paths.js";
import { isContained, realPathOf, sameRealPath } from "../utils/safe-path.js";

const number = z.union([z.string(), z.number()]);
const pair = z.tuple([number, number]);
const schema = z.strictObject({
  action: z.enum(["check", "fix", "render", "draw"]),
  world: z.string().min(1).optional().describe("CRF-relative Worlds/<terrain>/<mission>.ent."),
  layer: z.string().min(1).optional().describe("CRF-relative .layer file."),
  points: z.array(pair).min(3).max(MAX_POINTS).optional().describe("World [X, Z] pairs in metres."),
  borderId: z.string().min(1).optional().describe("Fix or render: select one border by the ID reported by check."),
  reversed: z.boolean().optional().describe("Points only: assume reversed shading (default true)."),
  mapSize: z.union([number, pair]).optional().describe("Square width or [X, Z] dimensions in metres."),
  crfPath: z.string().min(1).optional().describe(CRF_PATH_HELP),
  lobbyPath: z.string().min(1).optional().describe(LOBBY_PATH_HELP),
  source: z.enum(["clone", "workshop"]).optional().describe(SOURCE_HELP),
  session: z.string().regex(/^[0-9a-f]{32}$/).optional().describe("Draw: read an open draft using its session token."),
  close: z.boolean().optional().describe("Draw session: stop the local page."),
  format: z.enum(["text", "json"]).default("text"),
});
type Params = z.infer<typeof schema>;

const inRoot = (root: string, p: string) => isContained(realPathOf(root), realPathOf(p));
const hasCrf = (dir: string) => existsSync(join(dir, CRF_MARKER)) && inRoot(dir, join(dir, CRF_MARKER));
const scope = "Scope: borders identified by serialized class, entity name or prefab file name; a placement identified only by prefab ancestry is not scanned.";
const rule8 = "Rule 8 (in-game look, both sides, both zooms): not checked; only verify or a person proves the fill.";
const mapInput = "Map size source: input; origin (0,0) assumed, as the Lobby does.";

function drawReply(p: Params, reply: Awaited<ReturnType<ReturnType<typeof borderPages>["session"]>> & {
  url?: string; session?: string;
}) {
  const { lobby, drift, ...snapshot } = reply;
  const { status, corners, rules, mapSize, url, session, closed } = snapshot;
  const text = p.format === "json" ? JSON.stringify({ lobby, drift, ...snapshot, map: mapInput,
    preview: BORDER_PREVIEW_TITLE, previewLimit: BORDER_PREVIEW_LIMIT, rule8 }, null, 2)
    : [
      lobby, ...(drift ? [drift] : []), `Status: ${status}`, mapInput, `Map [X, Z]: ${mapSize.join(", ")} m`,
      "Frame-only draft; no terrain picture or disk writes.", BORDER_PREVIEW_TITLE, BORDER_PREVIEW_LIMIT,
      ...(url ? [`Open locally: ${url}`, `Session: ${session}`] : []),
      ...(closed ? ["Session closed."] : []),
      `Corners [X, Z]: ${JSON.stringify(corners)}`,
      ...(rules ?? []).map((r) => `R${r.rule} ${r.status}: ${r.detail}`), rule8,
    ].join("\n");
  return { content: [{ type: "text" as const, text }], isError: false };
}

function linkedCrf(dir: string, bases: string[]): boolean {
  if (!isAbsolute(dir) || !pathInside([dir], dir)) return false;
  try {
    const dotGit = join(dir, ".git");
    if (!inRoot(dir, dotGit) || !statSync(dotGit).isFile()) return false;
    const header = /^gitdir:[ \t]*(.+)$/.exec(readFileSync(dotGit, "utf8").split(/\r?\n/)[0]);
    if (!header) return false;
    const gitdir = resolve(dir, header[1].trim());
    const registry = dirname(gitdir), common = dirname(registry), main = dirname(common);
    if (basename(registry) !== "worktrees" || basename(common) !== ".git" ||
        !bases.some((b) => inRoot(b, gitdir)) || !inRoot(main, gitdir) || !hasCrf(main)) return false;
    const metadata = (name: string) => {
      const file = join(gitdir, name);
      if (!inRoot(gitdir, file)) throw new Error("worktree metadata leaves its directory");
      return resolve(gitdir, readFileSync(file, "utf8").trim());
    };
    return sameRealPath(metadata("commondir"), common) && sameRealPath(metadata("gitdir"), dotGit);
  } catch { return false; }
}

function workshop(config: Config, guid: string): CoalitionCopy | undefined {
  const root = config.workshopPath;
  if (!root || !existsSync(root)) return undefined;
  const name = readdirSync(root).sort().find((n) => n.toUpperCase().endsWith(`_${guid}`));
  if (!name) return undefined;
  const dir = join(root, name);
  if (!inRoot(root, dir) || !statSync(dir).isDirectory()) throw new Error(`Invalid Workshop folder: ${dir}`);
  for (const file of readdirSync(dir)) {
    if (/\.pak$|^ServerData\.json$/i.test(file) && !inRoot(dir, join(dir, file))) {
      throw new Error(`Workshop file leaves its addon root: ${file}`);
    }
  }
  let version = "(version unknown)";
  try {
    version = JSON.parse(readFileSync(join(dir, "ServerData.json"), "utf8").replace(/^\uFEFF/, "")).revision?.version ?? version;
  } catch {}
  return { ...makeLayer({ id: name, guid, title: name, source: "workshop", dir }, 0), label: `Workshop ${version} (${dir})` };
}

function findCrf(config: Config, p: Params, bases: string[]): CoalitionCopy | undefined {
  if (p.source === "workshop") return workshop(config, CRF_GUID);
  if (p.crfPath) {
    const within = pathInside(bases, p.crfPath);
    const dir = within && bases.some((b) => inRoot(b, within)) ? within
      : linkedCrf(p.crfPath, bases) ? resolve(p.crfPath) : undefined;
    if (!dir || !hasCrf(dir)) throw new Error("crfPath must name a CRF clone or a linked worktree of one under an allowed project folder");
    return cloneCopy(dir);
  }
  const root = config.projectPath;
  const names = existsSync(root) ? readdirSync(root).sort() : [];
  const first = config.defaultMod && names.includes(config.defaultMod) ? [config.defaultMod] : [];
  const dirs = [...new Set([...first, ...names])].map((name) => join(root, name));
  dirs.push(join(bases[1], "Coalition-Reforger-Framework"));
  const dir = dirs.find((d) => existsSync(d) && bases.some((b) => inRoot(b, d)) && hasCrf(d));
  return dir ? cloneCopy(dir) : p.source === "clone" ? undefined : workshop(config, CRF_GUID);
}

function findLobby(config: Config, p: Params, crf: CoalitionCopy | undefined, bases: string[]): CoalitionCopy | undefined {
  if (p.source === "workshop") return workshop(config, LOBBY_GUID);
  const beside = crf?.kind === "loose" ? join(dirname(crf.root), "COALITION-Lobby") : undefined;
  if (p.lobbyPath) {
    const within = pathInside(bases, p.lobbyPath);
    const linked = beside && linkedCrf(crf!.root, bases) && isAbsolute(p.lobbyPath) &&
      pathInside([p.lobbyPath], p.lobbyPath) && sameRealPath(beside, p.lobbyPath);
    const dir = within && bases.some((b) => inRoot(b, within)) ? within : linked ? resolve(p.lobbyPath) : undefined;
    if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) throw new Error("lobbyPath must name a Lobby folder under an allowed project folder or beside a linked CRF worktree");
    return cloneCopy(dir);
  }
  const dirs = [beside, ...bases.map((b) => join(b, "COALITION-Lobby"))];
  const dir = dirs.find((d) => d && existsSync(d) && statSync(d).isDirectory() &&
    (bases.some((b) => inRoot(b, d)) || (d === beside && linkedCrf(crf!.root, bases))));
  return dir ? cloneCopy(dir) : p.source === "clone" ? undefined : workshop(config, LOBBY_GUID);
}

export function registerMissionBorder(server: McpServer, config: Config): void {
  const pages = borderPages();
  server.registerTool("mission_border", {
    description: "Check Coalition game border rules, propose fixed points, render an SVG preview, or draw a draft on a local page. Does not write to the mission or verify in-game shading.",
    inputSchema: schema,
  }, async (p) => {
    let lobby = "Lobby not found; drift not checked";
    let drift: string | undefined;
    let size: Point | undefined;
    let scan = emptyScan();
    try {
      if (p.session !== undefined || p.close !== undefined) {
        if (p.action !== "draw" || !p.session || [p.world, p.layer, p.points, p.borderId, p.reversed,
          p.mapSize, p.crfPath, p.lobbyPath, p.source].some((v) => v !== undefined)) {
          throw new Error("Use action draw with session and optional close, without start options");
        }
        return drawReply(p, await pages.session(p.session, p.close ?? false));
      }
      if (p.source === "workshop" && (p.crfPath || p.lobbyPath)) throw new Error('source "workshop" does not accept clone paths');
      const bases = [config.projectPath, guideProjectsDir()];
      const crf = findCrf(config, p, bases);
      let copy;
      try { copy = findLobby(config, p, crf, bases); }
      catch (e) {
        if (p.lobbyPath) throw e;
        lobby = `WARNING: Lobby could not be resolved; drift not checked (${errorText(e)})`;
      }
      if (copy) {
        lobby = `Lobby: ${copy.label}`;
        try { drift = lobbyDrift(readLobbyBorder(copy), LOBBY_BORDER_BLOB); }
        catch { drift = "WARNING: COA_BorderBase.c could not be read; drift not checked"; }
      }
      const sources = [p.world, p.layer, p.points].filter((v) => v !== undefined).length;
      if (sources > 1 || (sources !== 1 && p.action !== "draw")) {
        throw new Error("Supply exactly one of world, layer or points");
      }
      if (p.reversed !== undefined && !p.points) throw new Error("reversed is only accepted with points");
      if (p.mapSize !== undefined) {
        const [x, z] = Array.isArray(p.mapSize) ? p.mapSize : [p.mapSize, p.mapSize];
        size = [scaled(x), scaled(z)];
        if (size.some((v) => v <= 0n || v > scaled(100000))) throw new Error("mapSize dimensions must be in (0, 100000] m");
      }
      let path: string | undefined;
      if (p.points) scan.borders.push(checkBorder("points", "Input points", p.points.map(([x, z]) => [scaled(x), scaled(z)]), size, undefined, p.reversed));
      else if (p.world || p.layer) {
        if (!crf) throw new Error("No CRF copy found");
        path = p.world
          ? relativeBorderPath(p.world, /^Worlds[/\\][^/\\]+[/\\][^/\\]+\.ent$/i)
          : relativeBorderPath(p.layer!, /\.layer$/i);
        scan = scanBorderSource(crf, path, !!p.world, size);
      }
      if (p.action === "draw" && !scan.errors.length && !scan.borders.some((b) => b.status === "refused")) {
        if (!size) throw new Error("draw requires mapSize");
        if (p.borderId !== undefined) throw new Error("borderId is only accepted with fix or render");
        if (scan.borders.length > 1) throw new Error("Draw starts with one border. Use a single-border layer or supply points");
        const border = scan.borders[0];
        if (border?.status !== "refused") {
          const override = border?.placement?.override?.toLowerCase();
          if (override !== undefined && !["0", "1", "false", "true"].includes(override)) {
            throw new Error("m_bReversed: expected 0 or 1 (or false or true)");
          }
          const reversed = border?.reversed ?? (override !== "0" && override !== "false");
          const keyPoints = crf && path ? borderKeyPoints(config, crf, copy, path, !!p.world) : [];
          return drawReply(p, { ...await pages.start(size, border?.points ?? [], keyPoints, reversed, lobby, drift), closed: false });
        }
      }
    } catch (e) { scan.errors.push(errorText(e)); }
    let { borders } = scan;
    const { errors, notes } = scan;
    if (p.world && borders.length > 1) notes.push("WARNING: Two or more game borders; one border serves both sides.");
    const preview = p.action === "render" ? BORDER_PREVIEW_TITLE : undefined;
    let changes: string[] | undefined;
    let rendered: ReturnType<typeof renderBorder> | undefined;
    if (!errors.length && !borders.some((b) => b.status === "refused")) {
      try {
        if (p.action === "check" || p.action === "draw") {
          if (p.borderId !== undefined) throw new Error("borderId is only accepted with fix or render");
        } else {
          const chosen = p.borderId === undefined ? (borders.length === 1 ? borders[0] : undefined)
            : borders.find((b) => b.id === p.borderId);
          if (!chosen || chosen.status === "refused") {
            throw new Error(`Select exactly one border with borderId. Available IDs: ${borders.map((b) => b.id).join(", ") || "(none)"}`);
          }
          if (p.action === "fix") {
            const fixed = fixBorder(chosen, size);
            borders = [fixed.border];
            changes = fixed.changes;
          } else {
            if (!size) throw new Error("render requires mapSize");
            rendered = renderBorder(chosen, size, drift?.startsWith("WARNING:") ? drift : lobby.startsWith("Lobby:") ? undefined : lobby);
            borders = [chosen];
          }
        }
      } catch (e) { errors.push(errorText(e)); }
    }
    const status = errors.length || borders.some((b) => b.status === "refused") ? "refused"
      : borders.some((b) => b.status === "fail") ? "fail"
      : !borders.length ? "not_found" : borders.some((b) => b.status === "incomplete") ? "incomplete" : "pass";
    const map = size ? mapInput
      : "Map size not supplied; origin (0,0) assumed, as the Lobby does.";
    const displayBorders = borders.map((b) => b.status === "refused" ? b : { ...b, points: b.points.map((point) => point.map((v) => decimal(v))) });
    const previewLimit = preview ? BORDER_PREVIEW_LIMIT : undefined;
    const reversal = rendered?.reversal;
    const text = p.format === "json"
      ? JSON.stringify({ lobby, drift, status, scope: p.world ? scope : undefined, map, borders: displayBorders, errors, notes,
        changes, preview, previewLimit, reversal, rule8 }, null, 2)
      : [
        lobby, ...(drift ? [drift] : []), `Status: ${status}`, ...(p.world ? [scope] : []), map, ...notes, ...errors,
        ...(preview ? [preview, BORDER_PREVIEW_LIMIT] : []), ...(reversal ? [reversal] : []), ...(changes ?? []),
        ...displayBorders.flatMap((b) => [
          `${b.id} ${b.name}: ${b.status}`,
          ...(b.status === "refused" ? [b.error] : b.rules.map((r) => `R${r.rule} ${r.status}: ${r.detail}`)),
          ...(changes && b.status !== "refused" ? [`Points [X, Z]: ${JSON.stringify(b.points)}`] : []),
        ]), rule8,
      ].join("\n");
    const content = [{ type: "text" as const, text }];
    if (rendered) content.push({ type: "text", text: rendered.svg });
    return { content, isError: status === "refused" };
  });
}
