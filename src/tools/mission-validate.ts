import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { copyLabels, CRF_READ_PATH_HELP, dataOnlyReason, LOBBY_READ_PATH_HELP, resolveCoalitionReadRoots, type CoalitionRoots } from "../utils/coalition-paths.js";
import { findPython, type PythonCommand } from "../utils/python.js";
import { isContained, realPathOf, validateProjectPath } from "../utils/safe-path.js";

const PY_FLAGS = ["-I", "-B", "-X", "utf8"];
const TIMEOUT_MS = 120_000;

export const SCRIPTS = {
  qa: "validate_mission.py",
  synopsis: "mission_synopsis.py",
  resources: "validate_resources.py",
} as const;
type Check = keyof typeof SCRIPTS;

export type QaKind = "ok" | "fail" | "warn" | "info" | "other";
export interface QaItem {
  world?: string;
  section?: string;
  kind: QaKind;
  text: string;
}
export interface QaReport {
  items: QaItem[];
  totals?: { failures: number; warnings: number; worlds: number };
}

const QA_KINDS: Record<string, QaKind> = { "[OK]": "ok", "[X]": "fail", "[!]": "warn", "[-]": "info" };

export function parseQaReport(stdout: string): QaReport {
  const report: QaReport = { items: [] };
  let world: string | undefined;
  let section: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("Scanned: ")) continue;
    const totals = /^(\d+) failure\(s\), (\d+) warning\(s\) across (\d+) world\(s\)\.$/.exec(line);
    if (totals) {
      report.totals = { failures: Number(totals[1]), warnings: Number(totals[2]), worlds: Number(totals[3]) };
    } else if (line.startsWith("# ")) {
      world = line.slice(2).replace(/\s+\(entity in .*\)$/, "");
      section = undefined;
    } else if (line.startsWith("## ")) {
      section = line.slice(3);
    } else {
      const m = /^(\[OK\]|\[X\]|\[!\]|\[-\]) (.*)$/.exec(line);
      report.items.push({ world, section, kind: m ? QA_KINDS[m[1]] : "other", text: m ? m[2] : line });
    }
  }
  return report;
}

export const CHECKS_START = "<!-- CRF_CHECKS_START -->";
export const CHECKS_END = "<!-- CRF_CHECKS_END -->";
export const SYNOPSIS_START = "<!-- CRF_SYNOPSIS_START -->";
export const SYNOPSIS_END = "<!-- CRF_SYNOPSIS_END -->";

export interface SynopsisReport {
  title?: string;
  checks?: string;
  ticked: number;
  total: number;
  synopsis?: string;
}

function markedBlock(text: string, start: string, end: string): string | undefined {
  const i = text.indexOf(start);
  const j = i < 0 ? -1 : text.indexOf(end, i);
  return j < 0 ? undefined : text.slice(i, j + end.length);
}

export function parseSynopsis(stdout: string): SynopsisReport {
  const checks = markedBlock(stdout, CHECKS_START, CHECKS_END);
  const boxes = (re: RegExp) => checks?.match(re)?.length ?? 0;
  return {
    title: /^Title: (.*)$/m.exec(stdout)?.[1],
    checks,
    ticked: boxes(/^- \[x\]/gm),
    total: boxes(/^- \[[ x]\]/gm),
    synopsis: markedBlock(stdout, SYNOPSIS_START, SYNOPSIS_END),
  };
}

export interface ResourceCheck {
  name: string;
  ok: boolean;
  failures: string[];
}
export interface ResourcesReport {
  checks: ResourceCheck[];
  problems?: number;
}

export function parseResources(stdout: string): ResourcesReport {
  const report: ResourcesReport = { checks: [] };
  for (const line of stdout.split(/\r?\n/)) {
    const head = /^\[(FAIL|  ok)\] (\S+) - /.exec(line);
    const total = /^(\d+) problem\(s\) found\.$/.exec(line);
    if (head) report.checks.push({ name: head[2], ok: head[1] !== "FAIL", failures: [] });
    else if (total) report.problems = Number(total[1]);
    else if (line === "All checks passed.") report.problems = 0;
    else if (/^\s+\S/.test(line) && report.checks.length) report.checks[report.checks.length - 1].failures.push(line.trim());
  }
  return report;
}

interface ScriptRun {
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
}

function runScript(py: PythonCommand, crf: string, script: string, args: string[]): Promise<ScriptRun> {
  const started = Date.now();
  return new Promise((done, fail) => {
    execFile(
      py.cmd,
      [...py.args, ...PY_FLAGS, join(crf, "Tools", "Validation", script), ...args],
      { cwd: crf, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true, encoding: "utf-8" },
      (err, stdout, stderr) => {
        const ms = Date.now() - started;
        if (!err) done({ code: 0, stdout, stderr, ms });
        else if (typeof err.code === "number" && !err.killed) done({ code: err.code, stdout, stderr, ms });
        else if (err.killed && typeof err.code !== "string") fail(new Error(`${script} did not finish in ${TIMEOUT_MS / 1000} s.`));
        else fail(err);
      }
    );
  });
}

const lastLine = (text: string) => text.trim().split(/\r?\n/).pop()?.trim() ?? "";
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface Params {
  world?: string;
  baseRef?: string;
  checks: Check[];
  crfPath?: string;
  lobbyPath?: string;
  extraRoots: string[];
  verbose: boolean;
}

async function missionValidate(p: Params, roots: CoalitionRoots): Promise<{ text: string; isError: boolean }> {
  const dataOnly = dataOnlyReason(roots);
  if (dataOnly) throw new Error(`${dataOnly}. Nothing ran.`);
  if (roots.crf.kind !== "loose") {
    throw new Error(`mission_validate needs a CRF clone: CRF's checks are Python scripts only a clone has (found ${roots.crf.label}). Clone CRF as the Coalition Mission Making Guide shows, or pass crfPath. Nothing ran.`);
  }
  if (roots.lobby.kind !== "loose") {
    throw new Error(
      `mission_validate needs a COALITION-Lobby clone beside CRF: mission_synopsis.py stops without the Lobby's scripts, and validate_mission.py and validate_resources.py skip the Lobby's checks (found only ${roots.lobby.label}). Clone CoalitionArma/COALITION-Lobby beside CRF or pass lobbyPath. Nothing ran.`
    );
  }
  const crf = roots.crf.root, lobby = roots.lobby.root;

  let target: string[];
  let label: string;
  if (p.world) {
    let abs: string;
    try {
      abs = validateProjectPath(crf, p.world);
      if (!isContained(realPathOf(crf), realPathOf(abs))) throw new Error("World leads outside CRF.");
    } catch {
      throw new Error(
        `World must be inside the CRF clone; the validator only finds mission .conf files in ${join(crf, "Missions", "<Terrain>")}.`
      );
    }
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) throw new Error(`World not found: ${abs}`);
    target = ["--world", abs];
    label = relative(crf, abs).replaceAll("\\", "/");
  } else {
    try {
      execFileSync("git", ["-C", crf, "rev-parse", "--verify", "--quiet", `${p.baseRef}^{commit}`], { windowsHide: true, timeout: 10_000, stdio: "ignore" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error("git not found. Install Git or add it to PATH to use baseRef. Nothing ran.");
      throw new Error(`baseRef not found in the CRF clone: ${p.baseRef}. Fetch it first or pass an existing ref (e.g. origin/release). Nothing ran.`);
    }
    target = ["--base-ref", p.baseRef!];
    label = `worlds changed against ${p.baseRef}`;
  }

  const extra = p.extraRoots.map((r) => resolve(r));
  const missing = extra.filter((r) => !existsSync(r));
  if (missing.length) throw new Error(`extraRoots not found: ${missing.join(", ")}`);

  const py = findPython();
  if (!py) throw new Error("Python 3 not found. Set ENFUSION_PYTHON to python.exe, or install Python 3.11+.");

  const projectArgs = [lobby, ...extra].flatMap((r) => ["--project", r]);
  const checks = [...new Set(p.checks)];
  const settled = await Promise.allSettled(
    checks.map((c) => runScript(py, crf, SCRIPTS[c], c === "resources" ? projectArgs : [...projectArgs, ...target]))
  );

  const got: Partial<Record<Check, ScriptRun>> = {};
  const errors: string[] = [];
  const ran: string[] = [];
  checks.forEach((c, i) => {
    const s = settled[i];
    if (s.status === "rejected") return void errors.push(`${SCRIPTS[c]}: ${errorText(s.reason)}`);
    const r = s.value;
    ran.push(`${SCRIPTS[c]} (${r.ms} ms)`);
    const crashed = /^Traceback \(most recent call last\)/m.test(r.stderr);
    if (!crashed && (r.code === 0 || (r.code === 1 && c !== "synopsis"))) got[c] = r;
    else errors.push(`${SCRIPTS[c]} exited with code ${r.code}: ${lastLine(r.stderr) || "no error output"}`);
  });

  const qaReport = got.qa && parseQaReport(got.qa.stdout);
  const noChanges = !!(got.qa?.code === 0 && p.baseRef && got.qa.stdout.trim() === "No .ent world specified or found - nothing to check.");
  const qa = qaReport?.totals?.worlds && !(got.qa?.code === 1 && qaReport.totals.failures === 0) ? qaReport : undefined;
  const synopsis = got.synopsis && parseSynopsis(got.synopsis.stdout);
  const syn = synopsis?.title && synopsis.total && synopsis.synopsis ? synopsis : undefined;
  const resources = got.resources && parseResources(got.resources.stdout);
  const res = resources?.problems !== undefined && !(resources.problems === 0 && (got.resources?.code === 1 || resources.checks.some((c) => !c.ok))) ? resources : undefined;
  const resProblems = res?.problems;
  for (const [check, valid] of [["qa", qa || noChanges], ["synopsis", syn], ["resources", res]] as const) {
    if (got[check] && !valid) errors.push(`${SCRIPTS[check]} did not report completed checks.`);
  }

  const counts: string[] = noChanges ? [`nothing changed against ${p.baseRef}`] : [];
  let failed = !!syn && syn.ticked !== syn.total;
  if (qa) {
    const count = (k: QaKind) => qa.items.filter((i) => i.kind === k).length;
    const failures = Math.max(qa.totals!.failures, count("fail"));
    const warnings = Math.max(qa.totals!.warnings, count("warn"));
    counts.push(`${failures} failures, ${warnings} warnings`);
    failed ||= got.qa!.code === 1 || failures > 0;
  }
  if (res) {
    counts.push(`${resProblems} resource problems`);
    failed ||= got.resources!.code === 1 || resProblems! > 0;
  }
  const verdict = errors.length ? "ERROR" : failed ? "FAIL" : noChanges ? "NOT RUN" : "PASS";

  const out = [`**Mission check: ${label}**  ${verdict}${counts.length ? ` (${counts.join(", ")})` : ""}`];
  if (syn) {
    if (syn.title === undefined) out.push(`mission_synopsis.py: ${got.synopsis!.stdout.trim()}`);
    else out.push(`Title CI will set: ${syn.title}`);
    if (syn.checks) {
      out.push(`PR automated checks: ${syn.ticked}/${syn.total} ticked`);
      out.push(...syn.checks.split(/\r?\n/).filter((l) => l.startsWith("- [ ]")));
    }
  }

  if (qa) {
    const multiWorld = (qa.totals?.worlds ?? 1) > 1;
    const list = (kind: QaKind, heading: string) => {
      const items = qa.items.filter((i) => i.kind === kind);
      if (!items.length) return;
      out.push("", `### ${heading} (${items.length})`);
      for (const i of items) {
        const where = [multiWorld ? i.world : undefined, i.section].filter(Boolean).join(" / ");
        out.push(`- ${where ? `[${where}] ` : ""}${i.text}`);
      }
    };
    list("fail", "Failures (validate_mission.py)");
    list("warn", "Warnings (validate_mission.py)");
    list("info", "Not verifiable offline");
    list("other", "Other output (validate_mission.py)");
    if (p.verbose) list("ok", "Passed");
  }

  if (res) {
    out.push("", `### Resource integrity (validate_resources.py): ${resProblems} problems`);
    for (const c of res.checks) {
      if (c.ok && !p.verbose) continue;
      out.push(`- ${c.ok ? "ok" : "FAIL"} ${c.name}`, ...c.failures.map((f) => `  - ${f}`));
    }
  }

  if (syn?.synopsis) out.push("", "### Synopsis (what the PR bot posts)", syn.synopsis);
  if (errors.length) out.push("", "### Errors", ...errors.map((e) => `- ${e}`));
  out.push("", `Ran: ${ran.join(", ") || "nothing"} with python ${py.version}. ${copyLabels(roots)}`);

  return { text: out.join("\n"), isError: errors.length > 0 };
}

export function registerMissionValidate(server: McpServer, config: Config): void {
  server.registerTool(
    "mission_validate",
    {
      description:
        "Run COALITION CRF's own mission checks offline, the same scripts CI runs on every mission PR: " +
        "validate_mission.py (mission QA), mission_synopsis.py (PR title, automated check ticks, synopsis) and " +
        "validate_resources.py (resource integrity across CRF and Lobby). Returns a verdict, then failures, warnings " +
        "and the synopsis. Read-only and no Workbench needed: it executes the Python scripts in place from the CRF " +
        "trusted checkout (python -I -B -X utf8) and writes nothing. Data-only copies are refused.",
      inputSchema: {
        world: z
          .string()
          .optional()
          .describe("Mission world, CRF-relative (e.g. 'Worlds/Arland/MyMission.ent') or absolute. Must be inside the CRF clone. Pass this or baseRef."),
        baseRef: z
          .string()
          .regex(/^(?!-)[\w./@{}^~-]+$/, "Must be a git ref such as origin/release")
          .optional()
          .describe("Git ref to diff against (e.g. 'origin/release'): checks the worlds the current CRF branch adds or changes, like CI. Pass this or world."),
        checks: z
          .array(z.enum(["qa", "synopsis", "resources"]))
          .min(1)
          .default(["qa", "synopsis"])
          .describe("Scripts to run. 'resources' scans both whole repos (slower, PR-wide). Default: qa and synopsis."),
        crfPath: z
          .string()
          .optional()
          .describe(CRF_READ_PATH_HELP),
        lobbyPath: z
          .string()
          .optional()
          .describe(`${LOBBY_READ_PATH_HELP} Validators require a trusted loose Lobby checkout.`),
        extraRoots: z
          .array(z.string())
          .default([])
          .describe("Extra --project roots, e.g. an extracted vanilla data folder so vanilla magazine wells resolve. Each must exist."),
        verbose: z.boolean().default(false).describe("Also list passed checks."),
      },
    },
    async (params) => {
      let roots: CoalitionRoots | undefined;
      try {
        if (!params.world === !params.baseRef) throw new Error("Pass exactly one of world or baseRef.");
        roots = resolveCoalitionReadRoots(config, params.crfPath, params.lobbyPath);
        const { text, isError } = await missionValidate(params, roots);
        return { content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) };
      } catch (e) {
        return { content: [{ type: "text" as const, text: errorText(e) + (roots ? `\n${copyLabels(roots)}` : "") }], isError: true };
      }
    }
  );
}
