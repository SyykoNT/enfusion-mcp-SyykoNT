import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isAbsolute } from "node:path";
import { z, type ZodRawShape } from "zod";
import type { Config } from "../config.js";
import { CRF_READ_PATH_HELP, dataOnlyReason, LOBBY_READ_PATH_HELP, pathInside, resolveCoalitionReadRoots } from "../utils/coalition-paths.js";
import { changedWorld, integrationOf, missionGit, type MissionGit } from "./mission-git.js";
import { registerMissionInspect } from "./mission-inspect.js";
import { missionNames } from "./mission-names.js";
import { finishedRun, runId, workbenchErrors } from "./mission-pr-draft.js";
import type { WorkbenchClient } from "../workbench/client.js";
import { noClient, type Chosen } from "../workbench/own-log.js";
import { registerMissionValidate } from "./mission-validate.js";
import { registerScriptCheck } from "./script-check.js";

export type RowStatus = "pass" | "fail" | "warn" | "not run" | "in game" | "you";
export interface Row { section: string; item: string; status: RowStatus; detail?: string }
export interface PreflightOptions { world?: string; crfPath?: string; lobbyPath?: string; base?: string; integrationBranch?: string; run?: string }

type Result = { content: { text: string }[]; isError?: boolean };
function toolHandler(register: (s: McpServer, c: Config) => void, config: Config): (args: Record<string, unknown>) => Promise<Result> {
  let schema: ZodRawShape = {};
  let handler: (a: unknown) => Promise<Result> = async () => ({ content: [{ text: "not registered" }], isError: true });
  register({ registerTool: (_n: string, def: { inputSchema: ZodRawShape }, h: typeof handler) => { schema = def.inputSchema; handler = h; } } as unknown as McpServer, config);
  return (args) => handler(z.object(schema).parse(args));
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const BEFORE = "Before you submit [p17]", SUBMIT = "Submitting [p19]", PR = "Pull request checklist [p19]";

async function compileRow(config: Config, log: Awaited<ReturnType<typeof workbenchErrors>>, crf: string | undefined, client?: WorkbenchClient): Promise<Row> {
  const c: Chosen | undefined = log.choice;
  const row = { section: BEFORE, item: c ? `Scripts compile (script_check live on run ${runId(c)})` : "Scripts compile (script_check)" };
  const skip = (detail: string): Row => ({ ...row, status: "not run", detail });
  if (!c) return skip(log.text);
  const id = runId(c);
  if (finishedRun(c)) return skip(`run ${id} has ended; script_check needs the running Workbench`);
  if (!client) return skip("no Workbench client");
  if (config.profile !== undefined) return skip("script_check is not available under a profile");
  if (!crf || !c.gproj || !isAbsolute(c.gproj) || !pathInside([crf], c.gproj)) return skip(`run ${id} loaded ${c.gproj ?? "an unknown project"}, not this CRF checkout`);
  try {
    const o = await client.portOwnerInfo();
    if (!o.owned || o.pid !== c.pid || o.created !== c.created) return skip(`the Workbench on this port is not run ${id}`);
    if (!c.valid()) return skip(`run ${id} could no longer be verified`);
    const result = await toolHandler((s, cfg) => registerScriptCheck(s, cfg, client, c), config)({ mode: "live" });
    const all = (result.content[0]?.text ?? "").split(/\r?\n/);
    const [heading, ...lines] = all;
    const pending = lines.find((l) => l.startsWith("`Pending: "));
    const noted = (r: ReturnType<typeof skip>) => (pending ? { ...r, detail: [r.detail, pending].filter(Boolean).join("\n") } : r);
    const at = all.findIndex((l) => /a dialog blocks Workbench\.?( Nothing was sent\.)?$/.test(l));
    const end = all.findIndex((l, i) => i > at && /^(ValidateScripts on |Server scripts |The call may still run|---$)/.test(l));
    const dialog = at < 0 ? [] : all.slice(at || 1, end < 0 ? undefined : end).filter(Boolean);
    if (heading.startsWith("not confirmed: ")) {
      return noted(skip([heading.slice("not confirmed: ".length), ...dialog.filter((l) => !heading.endsWith(l))].join("\n")));
    }
    if (heading !== "compiled" && heading !== "compile failed" && heading !== "not clean") return noted(skip(heading || "no script_check verdict"));
    if (!lines.some(line => line.startsWith(`Reload of Workbench PID ${c.pid} on port `) || line.startsWith(`ValidateScripts on Workbench PID ${c.pid} on port `))) return noted(skip(`script_check did not confirm a check of run ${id}`));
    if (heading !== "compile failed") {
      if (result.isError) return noted(skip("script_check returned an error"));
      const detail = [...lines.filter(l => l.startsWith("Server scripts were not checked")), ...(heading === "not clean" ? lines.filter(l => l.startsWith("- warning ")).slice(0, 3) : [])].join("\n");
      return noted({ ...row, status: "pass", ...(detail && { detail }) });
    }
    const errors = lines.filter(l => /^- error \S/.test(l));
    const detail = [lines.find(l => /^Errors: \d+, warnings: \d+\.$/.test(l)) ?? heading, ...errors.slice(0, 3), ...dialog].join("\n");
    return noted(result.isError && !errors.length ? skip(detail) : { ...row, status: "fail", detail });
  } catch (e) {
    return skip(errorText(e));
  }
}

export async function missionPreflight(config: Config, opts: PreflightOptions = {}, ownLog = noClient, client?: WorkbenchClient): Promise<{ rows: Row[]; world?: string; verdict: "go" | "no-go"; copies?: { crf: string; lobby: string } }> {
  const rows: Row[] = [];
  const roots = { crfPath: opts.crfPath, lobbyPath: opts.lobbyPath };
  let copies: ReturnType<typeof resolveCoalitionReadRoots> | undefined;
  let dataOnly: string | undefined;
  let g: MissionGit | undefined;
  let integration: ReturnType<typeof integrationOf> | undefined;
  let gitError: string | undefined;
  try {
    copies = resolveCoalitionReadRoots(config, roots.crfPath, roots.lobbyPath);
    dataOnly = dataOnlyReason(copies);
    if (dataOnly) throw new Error(dataOnly);
    g = missionGit(config, { ...roots, base: opts.base });
    integration = integrationOf(g, opts.integrationBranch);
  } catch (e) {
    gitError = errorText(e);
  }
  let world = opts.world;
  let worldError: string | undefined;
  if (!world && g) {
    try {
      world = changedWorld(g);
    } catch (e) {
      worldError = errorText(e);
    }
  }
  const noWorld = worldError ?? gitError ?? "no world";
  let sideWarnings: string[] = [];

  if (g && integration) {
    if (g.branch.startsWith("mission/")) {
      rows.push({ section: SUBMIT, item: "Branch is mission/<name> (CI runs Mission QA only there)", status: "pass", detail: `${g.branch}; ${integration.detail}` });
    } else {
      const item = integration.status === "pass" ? `Branch: task ${g.branch} into integration ${integration.ref} (mission/<name>; CI runs Mission QA only there)` : `Branch: task ${g.branch} into integration`;
      rows.push({ section: SUBMIT, item, status: integration.status, detail: integration.detail });
      rows.push({ section: SUBMIT, item: "Up to date with integration branch",
        ...(integration.status === "pass" ? { status: integration.behind ? "fail" : "pass", detail: `${integration.behind} behind, ${integration.ahead} ahead of ${integration.ref}, as of the last fetch` }
          : { status: "not run", detail: integration.detail }) });
    }
    rows.push({ section: SUBMIT, item: "Up to date with release", status: g.behind ? "fail" : "pass", detail: `${g.behind} behind ${g.base}, as of the last fetch${g.fetchedAt ? ` (${g.fetchedAt})` : " (never fetched)"}` });
    const open = g.files.filter((f) => f.where.some((w) => w !== "committed"));
    rows.push({ section: SUBMIT, item: "World, layers, .conf and added files committed", status: open.length ? "fail" : "pass", detail: open.length ? `${open.length} uncommitted or untracked: ${open.slice(0, 5).map((f) => f.path).join(", ")}${open.length > 5 ? ", ..." : ""}` : undefined });
    const handlers = g.warnings.filter((w) => w.startsWith("MCP handler files"));
    rows.push({ section: SUBMIT, item: "No MCP handler files in the change", status: handlers.length ? "fail" : "pass", detail: handlers[0] });
    const other = g.warnings.filter((w) => !w.startsWith("MCP handler files") && !w.startsWith("Branch ") && !/commits behind/.test(w));
    rows.push({ section: SUBMIT, item: "mission_git: files outside the mission folders, world and .conf pairs, metas", status: other.length ? "warn" : "pass", detail: other.join("; ") || undefined });
  } else {
    rows.push({ section: SUBMIT, item: "mission_git (branch, release, commits, handler files)", status: "not run", detail: gitError });
  }

  if (world) {
    try {
      if (!copies || dataOnly || copies.rejectedLobby) throw new Error(dataOnly ?? copies?.rejectedLobby ?? gitError);
      if (copies.crf.kind !== "loose") throw new Error("Branch naming needs a trusted CRF checkout, not the Workshop copy.");
      if (integration?.status !== "pass") throw new Error(integration?.detail ?? gitError);
      const notes = missionNames(config, { action: "check", world, branch: integration.branch, crfPath: copies.crf.root, ...(copies.lobby.kind === "loose" && { lobbyPath: copies.lobby.root }) }).split("\n").filter((l) => /^WARNING /.test(l));
      rows.push({ section: SUBMIT, item: "Names follow plugin 6 (world, .conf, in-game name, branch)", status: notes.length ? "fail" : "pass", detail: notes.map((l) => l.slice(8)).join("; ") || undefined });
    } catch (e) {
      rows.push({ section: SUBMIT, item: "Names follow plugin 6 (world, .conf, in-game name, branch)", status: "not run", detail: errorText(e) });
    }

    const v = dataOnly ? undefined
      : await toolHandler(registerMissionValidate, config)({ world, checks: ["qa", "synopsis", "resources"], ...roots }).catch((e) => ({ content: [{ text: errorText(e) }], isError: true }));
    const vt = v?.content[0]?.text ?? "";
    const summary = v?.isError ? null : /^\*\*Mission check: .*?\*\*  (?:PASS|FAIL|ERROR)(?: \((.*)\))?$/.exec(vt.split("\n")[0]);
    const qa = /(?:^|, )(\d+) failures, (\d+) warnings(?:, |$)/.exec(summary?.[1] ?? "");
    const res = /(?:^|, )(\d+) resource problems$/.exec(summary?.[1] ?? "");
    const ticks = summary && /^PR automated checks: (\d+)\/(\d+) ticked$/m.exec(vt.split("\n\n")[0]);
    const errs = dataOnly ?? vt.split("### Errors")[1]?.split("\n\nRan:")[0].trim().replace(/\n- /g, "; ").replace(/^- /, "")
      ?? (v?.isError && /^\*\*Mission check: .*?\*\*  PASS/.test(vt) ? "mission_validate returned an error" : undefined);
    rows.push(qa
      ? { section: SUBMIT, item: "Mission QA (validate_mission.py, as CI)", status: +qa[1] ? "fail" : +qa[2] ? "warn" : "pass", detail: `${qa[1]} failures, ${qa[2]} warnings` }
      : { section: SUBMIT, item: "Mission QA (validate_mission.py, as CI)", status: "not run", detail: errs ?? vt.split("\n")[0] });
    rows.push(res
      ? { section: SUBMIT, item: "Resource integrity (validate_resources.py, as CI)", status: +res[1] ? "fail" : "pass", detail: `${res[1]} problems` }
      : { section: SUBMIT, item: "Resource integrity (validate_resources.py, as CI)", status: "not run", detail: errs ?? vt.split("\n")[0] });
    rows.push(ticks && +ticks[2] > 0
      ? { section: PR, item: "Automatic boxes: mission file, .conf, play area and markers, briefings", status: ticks[1] === ticks[2] ? "pass" : "fail", detail: `${ticks[1]}/${ticks[2]} ticked${ticks[1] === ticks[2] ? "" : `; open: ${vt.split("\n").filter((l) => l.startsWith("- [ ]")).map((l) => l.slice(6)).join("; ")}`}` }
      : { section: PR, item: "Automatic boxes: mission file, .conf, play area and markers, briefings", status: "not run", detail: ticks ? "no automatic boxes reported" : errs ?? vt.split("\n")[0] });

    const ins = await toolHandler(registerMissionInspect, config)({ world, sections: ["sides", "rules"], format: "json", ...roots });
    if (ins.isError) rows.push({ section: SUBMIT, item: "mission_inspect rules", status: "not run", detail: ins.content[0].text });
    else {
      const j = JSON.parse(ins.content[0].text) as { rules: { level: string; text: string }[]; sideWarnings: string[] };
      const bad = j.rules.filter((r) => r.level !== "info");
      rows.push({ section: SUBMIT, item: "mission_inspect rules (COA_Lobby name, AI World, .conf, avoid-list compositions)", status: bad.some((r) => r.level === "error") ? "fail" : bad.length ? "warn" : "pass", detail: bad.map((r) => r.text).join("; ") || undefined });
      sideWarnings = j.sideWarnings;
    }
  } else {
    for (const item of ["Names follow plugin 6", "Mission QA, resources and automatic PR boxes", "mission_inspect rules"]) rows.push({ section: SUBMIT, item, status: "not run", detail: `${noWorld}; pass world` });
  }

  rows.push(
    { section: BEFORE, item: "Slot in as each side: slotting menu, factions and ratios", status: "in game" },
    { section: BEFORE, item: "Read every side's briefing in game", status: "in game" },
    { section: BEFORE, item: "Spawn in: each side's gearscript and safe start zone", status: "in game", detail: sideWarnings.length ? `files: ${sideWarnings.join("; ")}` : undefined },
    { section: BEFORE, item: "Play every objective through to a win for each side", status: "in game" },
    { section: BEFORE, item: "Check map markers and the play area border for each side", status: "in game" },
    { section: BEFORE, item: "Join in progress with Start only clients", status: "in game" },
  );
  const log = await workbenchErrors(ownLog, { run: opts.run, lane: config.lane, port: client?.port ?? config.workbenchPort });
  rows.push({ section: BEFORE, item: "Logs: no script errors", status: log.status, detail: log.choice ? `Read the Dedicated Server Tool's logs too. ${log.text}` : log.text });
  rows.push(await compileRow(config, log, copies?.crf.kind === "loose" ? copies.crf.root : undefined, client));

  rows.push({ section: PR, item: "Gearscripts tested in game", status: "in game" });
  rows.push({ section: PR, item: "Faction(s), Objectives and the briefing screenshot filled in", status: "you", detail: "mission_pr_draft drafts the text" });

  const auto = rows.filter((r) => r.status !== "in game" && r.status !== "you");
  return { rows, world, verdict: auto.some((r) => r.status === "fail" || r.status === "not run") ? "no-go" : "go",
    copies: copies && { crf: copies.crf.label, lobby: copies.lobby.label } };
}

const MARK: Record<RowStatus, string> = { pass: "[pass]", fail: "[FAIL]", warn: "[warn]", "not run": "[not run]", "in game": "[in game]", you: "[you]" };

export function formatPreflight(r: Awaited<ReturnType<typeof missionPreflight>>): string {
  const out = [`# Preflight ${r.world ?? "(no world)"}: ${r.verdict.toUpperCase()}`, "Automatic rows decide the verdict; [in game] and [you] rows are always yours to do."];
  if (r.copies) out.push(`CRF: ${r.copies.crf}`, `Lobby: ${r.copies.lobby}`);
  for (const section of [BEFORE, SUBMIT, PR]) {
    out.push("", `## ${section}`, ...r.rows.filter((x) => x.section === section).map((x) => `- ${MARK[x.status]} ${x.item}${x.detail ? `: ${x.detail}` : ""}`));
  }
  const open = r.rows.filter((x) => x.status === "in game" || x.status === "you").length;
  out.push("", `${r.rows.filter((x) => x.status === "fail").length} failed, ${r.rows.filter((x) => x.status === "warn").length} warnings, ${r.rows.filter((x) => x.status === "not run").length} not run, ${open} for you in game or in the PR. Read-only except for the named run's script reload.`);
  return out.join("\n");
}

export function registerMissionPreflight(server: McpServer, config: Config, ownLog = noClient, client?: WorkbenchClient): void {
  server.registerTool(
    "mission_preflight",
    {
      description:
        "One go/no-go before you push a mission branch: runs mission_git, mission_names check, mission_validate (qa, synopsis, " +
        "resources on the mission world) and mission_inspect rules, reads the named Workbench run's log, and reloads the named run's scripts once if it is live, owned and on this checkout. Prints the guide's Before You " +
        "Submit and pull request checklists with each row marked pass, FAIL, warn, not run, in game or you. Otherwise read-only; never fetches, " +
        "commits, pushes or posts.",
      inputSchema: {
        world: z.string().optional().describe("Mission world (.ent), CRF-relative or absolute (default: the one world the branch changes)"),
        crfPath: z.string().optional().describe(CRF_READ_PATH_HELP),
        lobbyPath: z.string().optional().describe(LOBBY_READ_PATH_HELP),
        base: z.string().optional().describe("Ref for mission_git (default origin/release)"),
        integrationBranch: z.string().optional().describe("Mission integration ref (default mission/*, inferred from upstream or shared commits)"),
        run: z.string().regex(/^wb-\d+-\d+$/).optional().describe("Workbench run ID (omit to list this session's runs without reading their logs)"),
        format: z.enum(["markdown", "json"]).optional().describe("Default markdown"),
      },
    },
    async ({ format, ...opts }) => {
      try {
        const r = await missionPreflight(config, opts, ownLog, client);
        return { content: [{ type: "text" as const, text: format === "json" ? JSON.stringify(r, null, 1) : formatPreflight(r) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: errorText(e) }], isError: true };
      }
    }
  );
}
