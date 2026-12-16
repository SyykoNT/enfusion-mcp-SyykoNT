import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { git, gitOrNull } from "../release/git.js";
import { copyLabels, CRF_READ_PATH_HELP, dataOnlyReason, LOBBY_READ_PATH_HELP, resolveCoalitionReadRoots } from "../utils/coalition-paths.js";
import { realPathOf } from "../utils/safe-path.js";

export type FileGroup = "world" | "conf" | "gearscripts" | "prefabs" | "other";
export interface ChangedFile { path: string; status: string; where: ("committed" | "uncommitted" | "untracked")[]; group: FileGroup }
export interface MissionGit {
  crf: string;
  branch: string;
  base: string;
  baseCommit: string;
  ahead: number;
  behind: number;
  fetchedAt: string | null;
  fetched: boolean;
  files: ChangedFile[];
  warnings: string[];
}
export interface MissionGitOptions { crfPath?: string; lobbyPath?: string; base?: string; fetch?: boolean }

const GROUPS: [FileGroup, RegExp][] = [
  ["world", /^Worlds\//i],
  ["conf", /^Missions\/.+\.conf(\.meta)?$/i],
  ["gearscripts", /^Configs\/Gearscripts\//i],
  ["prefabs", /^Prefabs[^/]*\//i],
];
const HANDLERS = /^Scripts\/WorkbenchGame\/EnfusionMCP(\/|\.meta$)/i;
const NEEDS_META = /\.(et|conf|ent|emat|edds|xob|layout)$/i;
const WORLD_REF = /^\s*World\s+"\{[0-9A-Fa-f]{16}\}([^"]+)"/m;
const list = (xs: string[], n = 10) => xs.slice(0, n).join(", ") + (xs.length > n ? `, and ${xs.length - n} more` : "");

export function resolveCommit(dir: string, ref: string): string | null {
  return ref.startsWith("-") ? null : gitOrNull(dir, ["rev-parse", "--verify", "-q", "--end-of-options", `${ref}^{commit}`]);
}

const branchPart = (ref: string) => ref.replace(/^refs\/(?:heads\/|remotes\/[^/]+\/)/, "");

export function integrationOf({ crf, base, baseCommit, branch }: MissionGit, explicit = "mission/*"):
  | { status: "not run" | "fail"; detail: string }
  | { status: "pass"; ref: string; branch: string; detail?: string; behind?: number; ahead?: number } {
  if (branch.startsWith("mission/")) return { status: "pass", ref: branch, branch, detail: "this is the integration branch" };
  const use = (ref: string, commit: string, detail?: string, shown = ref.replace(/^refs\/(?:heads|remotes)\//, "")) => {
    const name = branchPart(ref);
    if (!name.startsWith("mission/")) return { status: "fail" as const, detail: "CI runs Mission QA only on mission/ branches" };
    const counts = gitOrNull(crf, ["rev-list", "--left-right", "--count", `${commit}...HEAD`]);
    if (!counts) return { status: "not run" as const, detail: `could not compare HEAD with ${ref}` };
    const [behind, ahead] = counts.split(/\s+/).map(Number);
    return { status: "pass" as const, ref: shown, branch: name, detail, behind, ahead };
  };
  if (explicit !== "mission/*") {
    const commit = resolveCommit(crf, explicit);
    if (!commit) return { status: "not run", detail: `${explicit} does not resolve to a commit` };
    const ref = gitOrNull(crf, ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", explicit]);
    return use(ref ?? "", commit, undefined, explicit);
  }
  const upstream = gitOrNull(crf, ["rev-parse", "--symbolic-full-name", "@{upstream}"]);
  if (upstream && branchPart(upstream).startsWith("mission/")) {
    const commit = resolveCommit(crf, upstream);
    if (commit) return use(upstream, commit, "branch upstream");
  }
  const matches = new Map<string, { ref: string; commit: string }[]>();
  const refs = git(crf, ["for-each-ref", "--format=%(refname)", "refs/heads/mission", "refs/remotes"]).trim().split(/\r?\n/);
  for (const ref of refs) {
    if (!/^refs\/(?:heads\/|remotes\/[^/]+\/)mission\//.test(ref)) continue;
    const commit = resolveCommit(crf, ref);
    if (!commit) continue;
    const shared = gitOrNull(crf, ["merge-base", commit, "HEAD"]);
    if (!shared || !(Number(gitOrNull(crf, ["rev-list", "--count", `${baseCommit}..${shared}`])) > 0)) continue;
    const name = branchPart(ref);
    const candidates = matches.get(name) ?? [];
    candidates.push({ ref, commit });
    matches.set(name, candidates);
  }
  if (!matches.size) return { status: "not run", detail: `no mission/* branch shares commits with HEAD beyond ${base}; pass integrationBranch` };
  const candidates = [...matches.values()].flat();
  const names = candidates.map((c) => c.ref.replace(/^refs\/(?:heads|remotes)\//, "")).join(", ");
  const local = candidates.find((c) => c.ref.startsWith("refs/heads/"));
  if (matches.size !== 1 || (candidates.length > 1 && !local)) {
    return { status: "not run", detail: `several mission/* branches share commits with HEAD: ${names}; pass integrationBranch` };
  }
  const picked = local ?? candidates[0];
  return use(picked.ref, picked.commit, candidates.length > 1 ? `candidates: ${names}; using the local branch` : undefined);
}

function missionConfs(crf: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const e of readdirSync(join(crf, rel), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${rel}/${e.name}`);
      else if (/\.conf$/i.test(e.name)) out.push(`${rel}/${e.name}`);
    }
  };
  if (existsSync(join(crf, "Missions"))) walk("Missions");
  return out;
}

export function missionGit(config: Config, opts: MissionGitOptions = {}): MissionGit {
  const roots = resolveCoalitionReadRoots(config, opts.crfPath, opts.lobbyPath);
  const dataOnly = dataOnlyReason(roots);
  if (dataOnly) throw new Error(`mission_git did not run: ${dataOnly}.\n${copyLabels(roots)}`);
  if (roots.crf.kind !== "loose") {
    throw new Error(`mission_git needs a CRF clone: it reads the branch with git (found ${roots.crf.label}). Clone CRF as the Coalition Mission Making Guide shows, or pass crfPath.`);
  }
  const crf = roots.crf.root;
  const top = gitOrNull(crf, ["rev-parse", "--show-toplevel"]);
  if (!top || realPathOf(top) !== realPathOf(crf)) throw new Error(`${crf} is not a git clone of its own.`);
  if (opts.fetch) git(crf, ["fetch", "origin", "release"]);
  const base = opts.base ?? "origin/release";
  const baseCommit = resolveCommit(crf, base);
  if (!baseCommit) throw new Error(`${base} is not a commit in ${crf}. Fetch release first (fetch: true) or pass base.`);

  const branch = gitOrNull(crf, ["branch", "--show-current"]) || "(detached)";
  const [behind, ahead] = (gitOrNull(crf, ["rev-list", "--left-right", "--count", `${baseCommit}...HEAD`]) ?? "0 0").split(/\s+/).map(Number);
  const fetchHead = resolve(crf, git(crf, ["rev-parse", "--git-path", "FETCH_HEAD"]).trim());
  const fetchedAt = existsSync(fetchHead) ? statSync(fetchHead).mtime.toISOString() : null;

  const files = new Map<string, ChangedFile>();
  const add = (path: string, status: string, where: ChangedFile["where"][number]) => {
    const f = files.get(path);
    if (f) f.where.push(where);
    else files.set(path, { path, status, where: [where], group: GROUPS.find(([, re]) => re.test(path))?.[0] ?? "other" });
  };
  const diff = git(crf, ["diff", "--name-status", "--no-renames", "-z", `${baseCommit}...HEAD`]).split("\0");
  for (let i = 0; i + 1 < diff.length; i += 2) if (diff[i]) add(diff[i + 1], diff[i], "committed");
  const status = git(crf, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0");
  for (let i = 0; i < status.length; i++) {
    const e = status[i];
    if (!e) continue;
    if (e.startsWith("??")) add(e.slice(3), "A", "untracked");
    else add(e.slice(3), e.slice(0, 2).trim(), "uncommitted");
    if (/^[RC]/.test(e)) i++;
  }

  const warnings: string[] = [];
  if (!branch.startsWith("mission/")) warnings.push(`Branch ${branch} is not mission/<name>: CRF's Mission QA checklist job runs only on mission/ branches (validate.yml)`);
  if (behind) warnings.push(`${behind} commits behind ${base}: update the branch from release before you push`);
  const changed = [...files.values()];
  const live = changed.filter((f) => f.status !== "D");
  const handlers = live.filter((f) => HANDLERS.test(f.path)).map((f) => f.path);
  if (handlers.length) warnings.push(`MCP handler files in the change: ${list(handlers)} (run wb_cleanup; never commit them)`);
  const outside = live.filter((f) => f.group === "other" && !HANDLERS.test(f.path)).map((f) => f.path);
  if (outside.length) warnings.push(`Files outside the mission folders (Worlds, Missions, Configs/Gearscripts, Prefabs): ${list(outside)}`);

  const confs = missionConfs(crf).map((c) => ({ conf: c, world: readFileSync(join(crf, c), "utf-8").match(WORLD_REF)?.[1] }));
  for (const w of live.filter((f) => /^Worlds\/.+\.ent$/i.test(f.path))) {
    if (!confs.some((c) => c.world?.toLowerCase() === w.path.toLowerCase())) warnings.push(`World ${w.path} has no mission .conf in Missions/ (plugin 6 not run?)`);
  }
  for (const c of live.filter((f) => f.group === "conf" && /\.conf$/i.test(f.path))) {
    const world = confs.find((x) => x.conf.toLowerCase() === c.path.toLowerCase())?.world;
    if (world && !existsSync(join(crf, world))) warnings.push(`${c.path} points at ${world}, which does not exist`);
  }
  const noMeta = live.filter((f) => f.status === "A" && NEEDS_META.test(f.path) && !existsSync(join(crf, `${f.path}.meta`))).map((f) => f.path);
  if (noMeta.length) warnings.push(`New resources without a .meta: ${list(noMeta)} (register them in Workbench)`);

  return { crf, branch, base, baseCommit, ahead, behind, fetchedAt, fetched: !!opts.fetch, files: changed, warnings };
}

export function changedWorld(r: MissionGit): string {
  const worlds = [...new Set(r.files.filter((f) => f.status !== "D").map((f) => f.path.replace(/_Layers\/[^/]+\.layer$/i, ".ent")).filter((p) => /^Worlds\/.+\.ent$/i.test(p)))];
  if (worlds.length !== 1) throw new Error(worlds.length ? `Several worlds changed (${worlds.join(", ")}): pass world.` : `No world changed against ${r.base}: pass world.`);
  return worlds[0];
}

export function formatMissionGit(r: MissionGit): string {
  const age = r.fetchedAt ? `${((Date.now() - Date.parse(r.fetchedAt)) / 3_600_000).toFixed(1)} h ago (${r.fetchedAt})` : "never";
  const out = [
    `# Mission branch ${r.branch}`,
    r.crf,
    "",
    `- Against ${r.base} (${r.baseCommit.slice(0, 8)}): ${r.ahead} ahead, ${r.behind} behind`,
    `- Last fetch: ${age}${r.fetched ? " (fetched by this call)" : "; counts are as of then"}`,
  ];
  const titles: [FileGroup, string][] = [["world", "World and layers"], ["conf", "Mission .conf"], ["gearscripts", "Gearscripts"], ["prefabs", "Prefabs"], ["other", "Other"]];
  out.push("", `## Changed files (${r.files.length})`);
  if (!r.files.length) out.push("- none");
  for (const [g, title] of titles) {
    const fs = r.files.filter((f) => f.group === g);
    if (fs.length) out.push(`### ${title} (${fs.length})`, ...fs.map((f) => `- ${f.status} ${f.path} (${f.where.join(", ")})`));
  }
  out.push("", "## Warnings", ...(r.warnings.length ? r.warnings.map((w) => `- ${w}`) : ["- none"]));
  out.push("", `Read-only${r.fetched ? ", except the fetch you asked for" : ""}. Status, refs and files unchanged.`);
  return out.join("\n");
}

export function registerMissionGit(server: McpServer, config: Config): void {
  server.registerTool(
    "mission_git",
    {
      description:
        "Read-only branch and change report for a mission branch in a CRF clone: current branch (warns unless mission/<name>), " +
        "commits ahead and behind origin/release as of the last fetch, files changed against it grouped as world and layers, " +
        ".conf, gearscripts, prefabs and other, and warnings for MCP handler files, files outside the mission folders, a world " +
        "without a .conf or the reverse, and new resources without a .meta. fetch: true runs git fetch origin release first (writes refs).",
      inputSchema: {
        crfPath: z.string().optional().describe(`${CRF_READ_PATH_HELP} Git runs only from a trusted checkout.`),
        lobbyPath: z.string().optional().describe(LOBBY_READ_PATH_HELP),
        base: z.string().optional().describe("Ref to compare with (default origin/release)"),
        fetch: z.boolean().optional().describe("Run git fetch origin release first; writes refs, so only when the user asks"),
        format: z.enum(["markdown", "json"]).optional().describe("Default markdown"),
      },
    },
    async ({ format, ...opts }) => {
      try {
        const r = missionGit(config, opts);
        return { content: [{ type: "text" as const, text: format === "json" ? JSON.stringify(r, null, 1) : formatMissionGit(r) }] };
      } catch (e) {
        return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true };
      }
    }
  );
}
