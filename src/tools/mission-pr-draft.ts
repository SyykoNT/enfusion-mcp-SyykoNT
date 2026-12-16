import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { components, member, prop, SIDES, textOf, type Side } from "../coalition/mission-model.js";
import { prefabClassifier, type PrefabKind } from "../coalition/mission-prefabs.js";
import { taskEntries } from "../coalition/name-refs.js";
import { installedAddons } from "../pak/stack.js";
import { gitOrNull } from "../release/git.js";
import { resolveCoalitionRoots, type CoalitionCopy } from "../utils/coalition-paths.js";
import { enumDefault, loadLobbyEnums } from "../utils/lobby-enums.js";
import { stripGuid } from "../utils/prefab-ancestry.js";
import { logLine, noClient, pinLog, type Chosen, type ResolveWorkbench } from "../workbench/own-log.js";
import { KNOWN_NOISE } from "../workbench/known-noise.js";
import { parseScriptErrors, SCRIPT_ERROR } from "../workbench/script-errors.js";
import { SETTINGS_FIELD } from "./gearscript-inspect.js";
import { loadLobbyMission } from "./mission-inspect.js";
import { changedWorld, missionGit } from "./mission-git.js";

const ROLES = ["Attacking", "Defending", "NA"] as const;
export interface PrDraftOptions {
  world?: string;
  crfPath?: string;
  lobbyPath?: string;
  base?: string;
  roles?: Partial<Record<Side, (typeof ROLES)[number]>>;
}

const ASSETS: [PrefabKind, string][] = [["msp", "MSP"], ["vehicleSpawner", "vehicle spawner"], ["depot", "vehicle depot"]];
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const deps = (gproj: string | null) => [...(gproj ?? "").matchAll(/"([0-9A-Fa-f]{16})"/g)].map((m) => m[1].toUpperCase());

function factionOf(copies: CoalitionCopy[], gearscript: string): string | undefined {
  const text = copies.map((c) => textOf(c, stripGuid(gearscript))).find((t) => t !== undefined);
  return text?.match(/^\s*m_FactionName\s+"([^"]+)"/m)?.[1];
}

const RUN_SCAN = 20;
export const runId = ({ pid, created }: Chosen) => `wb-${pid}-${created}`;
export const finishedRun = (c: Chosen) => c.why.startsWith("finished run");

export async function workbenchErrors(ownLog: ResolveWorkbench, named?: { run?: string; lane?: string; port: number }):
  Promise<{ status: "pass" | "fail" | "not run"; text: string; choice?: Chosen }> {
  let c: Awaited<ReturnType<ResolveWorkbench>>[number];
  if (named) {
    const runs = (await ownLog(RUN_SCAN)).filter((r): r is Chosen => !("undecided" in r) && !r.why.startsWith("no launch record"));
    if (!named.run) return {
      status: "not run",
      text: `name the run to read: run: <id>; this session's runs: ${runs.map(r => `${runId(r)} (${r.folder}, ${finishedRun(r) ? "finished" : "live"})`).join(", ") || "none"}`,
    };
    const chosen = runs.find(r => runId(r) === named.run);
    if (!chosen) return {
      status: "not run",
      text: `Logs: run ${named.run} is not a Workbench run of this session (lane ${named.lane ?? "none"}, port ${named.port}). This session's runs: ${runs.map(runId).join(", ") || "none"}.`,
    };
    c = chosen;
  } else {
    [c] = await ownLog();
  }
  const line = logLine(c);
  if ("undecided" in c) return { status: "not run", text: line };
  const choice = named ? c : undefined;
  try {
    const pin = pinLog(c.folder, "error", c.valid) ?? pinLog(c.folder, "console", c.valid);
    if (!pin) return { status: "not run", text: `${line}\nNo error.log or console.log`, choice };
    const fd = pin.open();
    let data: string;
    try { data = readFileSync(fd, "utf8"); } finally { closeSync(fd); }
    const counts = new Map<string, number>();
    const count = (id: string, n = 1) => counts.set(id, (counts.get(id) ?? 0) + n);
    const s = await parseScriptErrors(data.split(/\r?\n/).map(raw => {
      const msg = SCRIPT_ERROR.exec(raw)?.[1];
      const noise = KNOWN_NOISE.find(n => n.kind === "error" && n.match === msg);
      if (!noise) return raw;
      count(noise.id);
      return raw.slice(0, 12);
    }));
    const kn3 = KNOWN_NOISE[2];
    const groups = s.groups.filter(g => {
      const top = g.frames[0];
      if (g.kind !== "vme" || !g.key.startsWith(`vme|${kn3.match}`) || !top ||
          !/(^|[\\/])SCR_PlayerIdentityUtils\.c$/i.test(top.file) || top.func !== "GetPlayerIdentityId") return true;
      count(kn3.id, g.count);
      return false;
    });
    const vme = s.vme - (counts.get(kn3.id) ?? 0);
    const noise = counts.size ? ` Known noise: ${KNOWN_NOISE.filter(n => counts.has(n.id)).map(n => `${n.id} x${counts.get(n.id)}`).join(", ")}.` : "";
    if (c.bestEffort && !s.errors && !vme) return { status: "not run", text: `${line}\nshared log root: a clean log is not proof that no errors occurred; give the lane a logs folder for a proven log${noise}`, choice };
    return { status: s.errors || vme ? "fail" : "pass", text: `${line}\n${plural(s.errors, "script error")} and ${plural(vme, "VM exception")} in ${plural(groups.length, "group")} (script_errors has the details).${noise}`, choice };
  } catch (e) { return { status: "not run", text: `${line}\n${(e as Error).message}`, choice }; }
}

export async function missionPrDraft(config: Config, opts: PrDraftOptions = {}, ownLog = noClient): Promise<{ text: string; unfilled: string[] }> {
  const roots = resolveCoalitionRoots(config, opts.crfPath, opts.lobbyPath);
  const { crf, lobby: lobbyCopy } = roots;
  const unfilled: string[] = [];
  let branch: ReturnType<typeof missionGit> | undefined;
  try {
    branch = missionGit(config, { crfPath: opts.crfPath, lobbyPath: opts.lobbyPath, base: opts.base });
  } catch (e) {
    if (!opts.world) throw e;
    unfilled.push(`Links to Added Mods: ${(e as Error).message}`);
  }
  const world = opts.world ?? changedWorld(branch!);
  const m = loadLobbyMission(config, roots, world);
  const classify = prefabClassifier(config, [...new Set([lobbyCopy, crf, m.copy])]);
  const classes = m.entities.map((e) => ({ e, c: classify(e.prefab, e.className) }));

  const sides = SIDES.filter((s) => m.slots[s]);
  const faction: string[] = [];
  for (const side of sides) {
    const gs = prop(member(m.lobby.node, SETTINGS_FIELD[side]), "m_rGearScript");
    const name = gs && (factionOf([crf, lobbyCopy], gs) ?? basename(stripGuid(gs), ".conf"));
    if (!gs) unfilled.push(`${side} faction: no gearscript set in ${SETTINGS_FIELD[side]}`);
    if (!opts.roles?.[side]) unfilled.push(`${side}: Attacking, Defending or NA (your call)`);
    const assets = ASSETS.map(([kind, word]) => {
      const named = classes.filter((x) => x.c?.kind === kind && x.c.side === side).map((x) => x.e.name);
      return named.length ? `${plural(named.length, word)}${named.some(Boolean) ? ` (${named.filter(Boolean).join(", ")})` : ""}` : "";
    }).filter(Boolean);
    faction.push(`${side} - ${name ?? "(fill in faction)"} - ${opts.roles?.[side] ?? "Attacking/Defending/NA"}`, `${side} Assets: ${assets.join(", ") || "(none in the files)"}`, "");
  }
  const vehicles = m.entities.filter((e) => e.prefab && /^Prefabs\/Vehicles\//i.test(stripGuid(e.prefab))).map((e) => e.name ?? basename(stripGuid(e.prefab!), ".et"));
  if (vehicles.length) unfilled.push(`Placed vehicles have no side in the files; add them to the right Assets line: ${vehicles.join(", ")}`);
  for (const s of SIDES.filter((x) => !m.slots[x])) unfilled.push(`${s}: no slots, line left out`);

  const modes = components(m.lobby).map((c) => c.type).filter((t) => /game ?mode/i.test(t));
  const entries = taskEntries(m.entities);
  const enums = entries.length ? loadLobbyEnums([lobbyCopy, crf]) : new Map();
  const unset = (e: string) => `${enumDefault(enums, e) ?? "?"} (default)`;
  const objectives = [
    ...modes.map((t) => `- Game mode: ${t}`),
    ...entries.map((t) => `- ${t.label ?? "New Task"}: ${t.type ?? unset("CRF_EObjectiveTaskType")} for ${t.side ?? unset("CRF_EObjectiveNotifySide")}`),
  ];
  if (!objectives.length) unfilled.push("Objectives: no game mode component or Task Creator entry on COA_Lobby");
  unfilled.push("Objectives: win conditions in your own words");

  const testing = (await workbenchErrors(ownLog)).text;
  const links: string[] = [];
  if (branch) {
    const before = new Set(deps(gitOrNull(crf.root, ["show", `${branch.baseCommit}:addon.gproj`])));
    const now = deps(textOf(crf, "addon.gproj") ?? null);
    const added = now.filter((g) => !before.has(g));
    const removed = [...before].filter((g) => !now.includes(g));
    const names = added.length || removed.length ? installedAddons(config) : new Map();
    const label = (g: string) => names.get(g)?.name ?? g;
    links.push(...added.map((g) => `- ${label(g)}: https://reforger.armaplatform.com/workshop/${g} (purpose: fill in)`));
    links.push(...removed.map((g) => `- Removed: ${label(g)} (${g})`));
    if (added.length) unfilled.push("Links to Added Mods: the purpose of each mod");
  }

  const text = [
    `<!-- Draft from ${m.worldRel} by mission_pr_draft. Paste into the matching sections; you own the text. Title, Automated Checks and Synopsis are filled by CI. -->`,
    "",
    "**Faction(s):**",
    "",
    ...faction,
    "**Objectives/Win Conditions:**",
    "",
    ...(objectives.length ? objectives : ["<mission objectives>"]),
    "",
    "**Any Technical testing needed? Triggers? Scripts?:**",
    "",
    testing ? `${testing} <enter text here>` : "<enter text here>",
    "",
    "**Links to Added Mods**",
    "",
    ...(links.length ? links : [branch ? "None (addon.gproj dependencies unchanged)" : "<enter name link and purpose here>"]),
    "",
    "**Design concept/thoughts:**",
    "",
    "<enter text here>",
    "",
    "**Other Notes:**",
    "",
    "<Assets? Admin notes? Anything else?>",
  ];
  unfilled.push("Mission Briefing Screenshot, Design concept/thoughts, Other Notes: yours to write");
  return { text: text.join("\n"), unfilled };
}

export function registerMissionPrDraft(server: McpServer, config: Config, ownLog = noClient): void {
  server.registerTool(
    "mission_pr_draft",
    {
      description:
        "Draft the hand-filled sections of CRF's mission PR template from the mission files: one 'SIDE - faction - Attacking/Defending/NA' " +
        "line per slotted side (faction from the side's gearscript), assets per side (MSPs, vehicle spawners, depots), objectives from game " +
        "mode components and Task Creator entries, a testing note from this session's Workbench log, and mods added to addon.gproj against " +
        "origin/release. Lists what it could not fill. Returns text only: never posts, never touches GitHub.",
      inputSchema: {
        world: z.string().optional().describe("Mission world (.ent), CRF-relative or absolute (default: the one world the branch changes)"),
        crfPath: z.string().optional().describe("CRF clone inside the project path, or a git worktree of one (default: found under the project path)"),
        lobbyPath: z.string().optional().describe("COALITION-Lobby clone (default: CRF's sibling; a junction to the Lobby clone beside a worktree CRF works)"),
        base: z.string().optional().describe("Ref for the addon.gproj comparison (default origin/release)"),
        roles: z.object(Object.fromEntries(SIDES.map((s) => [s, z.enum(ROLES).optional()]))).optional()
          .describe("Attacking, Defending or NA per side, when the author has decided; otherwise the line keeps 'Attacking/Defending/NA'"),
      },
    },
    async (opts) => {
      try {
        const r = await missionPrDraft(config, opts as PrDraftOptions, ownLog);
        return { content: [{ type: "text" as const, text: `${r.text}\n\n---\nNot filled from the files:\n${r.unfilled.map((u) => `- ${u}`).join("\n")}` }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true };
      }
    }
  );
}
