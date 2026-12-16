import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { findPython } from "../utils/python.js";
import { linkOnPath } from "../utils/instances.js";

export const repo = "CoalitionArma/Coalition-Reforger-Framework";
export const CI_SYNOPSIS_ARGS = ["--root", "pr", "--project", "COALITION-Lobby", "--base-ref", "base/release"] as const;
const url = `https://github.com/${repo}.git`;
type PrJson = { title: string; body: string; author: { login: string } };
export type Options = {
  mode: "generate" | "verify-pr" | "apply-pr"; source?: string; sha?: string; prJson?: PrJson;
  prNumber?: number; body?: string; confirm?: string; asOf?: { mergedAt: string; baseSha: string };
};
export type Runner = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string; stderr?: string }>;
const run: Runner = (cmd, args, cwd, env) => new Promise((ok, fail) => {
  execFile(cmd, args, { cwd, env, timeout: 300_000, maxBuffer: 16 << 20, windowsHide: true }, (err, stdout, stderr) => {
    if (err && (err.killed || typeof err.code !== "number")) fail(new Error(`Could not run ${cmd === "git" || cmd === "gh" ? cmd : "Python"}`));
    else ok({ code: Number(err?.code ?? 0), stdout, stderr });
  });
});
const lf = (s: string) => s.replace(/\r\n/g, "\n");
const marker = (kind: string, end: string) => `<!-- CRF_${kind}_${end} -->`;
function block(text: string, kind: string) {
  const start = marker(kind, "START"), end = marker(kind, "END");
  const a = text.indexOf(start), b = text.indexOf(end);
  return a >= 0 && b > a && text.lastIndexOf(start) === a && text.lastIndexOf(end) === b ? text.slice(a, b + end.length) : null;
}
function inspectTree(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw new Error(`Cleanup refused: link inside ${dir}`);
    if (entry.isDirectory()) inspectTree(join(dir, entry.name));
  }
}
const full = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{40}$/i.test(s);
function difference(a: string, b: string) {
  const x = a.split("\n"), y = b.split("\n");
  const i = Array.from({ length: Math.max(x.length, y.length) }, (_, n) => n).find(n => x[n] !== y[n]);
  return i === undefined ? "match" : `line ${i + 1}: ${JSON.stringify(x[i])} -> ${JSON.stringify(y[i])}`;
}
function section(body: string, heading: string) {
  const lines = lf(body).split("\n");
  const i = lines.indexOf(`**${heading}**`);
  if (i < 0) return "";
  const rest = lines.slice(i + 1), end = rest.findIndex(s => s.startsWith("**"));
  return rest.slice(0, end < 0 ? undefined : end).join("\n");
}
function sides(synopsis: string) {
  return [...synopsis.matchAll(/^## Slotting - (\w+) \(([1-9]\d*) slots?\)/gm)].map(m => m[1]);
}
function allowedBody(old: string, checks: string, synopsis: string) {
  const nl = "\n";
  let expected = old;
  for (const [kind, heading, replacement] of [
    ["CHECKS", "**Automated Checks:**", checks], ["SYNOPSIS", "**Mission Synopsis:**", synopsis],
  ]) {
    const prior = block(expected, kind);
    if (prior) expected = expected.replace(prior, () => replacement);
    else {
      if (expected.includes(marker(kind, "START")) || expected.includes(marker(kind, "END"))) throw new Error("Ambiguous PR markers");
      const lines = expected.split(nl), i = lines.indexOf(heading);
      if (i < 0) expected += `${nl}${nl}${heading}${nl}${nl}${replacement}${nl}`;
      else {
        let j = i + 1;
        while (j < lines.length && (!lines[j] || lines[j] === "<!-- Filled in automatically on every push -->")) j++;
        lines.splice(i + 1, j - i - 1, "", replacement, "");
        expected = lines.join(nl);
      }
    }
  }
  const used = sides(synopsis);
  const placeholders = new Map([["BLUFOR", "US 80s"], ["OPFOR", "USSR 80s"], ["INDFOR", "FIA"], ["CIV", "Civvies"]]);
  const lines = expected.split(nl);
  const faction = lines.indexOf("**Faction(s):**");
  for (let i = faction + 1; faction >= 0 && i < lines.length && !lines[i].startsWith("**");) {
    const m = /^(BLUFOR|OPFOR|INDFOR|CIV) - \(EX\. [^)]*\) - Attacking\/Defending\/NA[ \t]*$/.exec(lines[i]);
    if (!m || used.includes(m[1]) || lines[i].trimEnd() !== `${m[1]} - (EX. ${placeholders.get(m[1])}) - Attacking/Defending/NA`) { i++; continue; }
    lines.splice(i, 1);
    if (lines[i]?.trimEnd() === `${m[1]} Assets:`) lines.splice(i, 1);
    if (i && lines[i - 1] === "" && lines[i] === "") lines.splice(i, 1);
  }
  return lines.join(nl);
}

export async function prSynopsis(o: Options, runner: Runner = run, python = findPython) {
  const n = o.prNumber;
  if ((n !== undefined || o.mode !== "generate") && (!Number.isSafeInteger(n) || !(n! > 0))) throw new Error("Expected a positive integer PR number");
  if (o.mode === "apply-pr" && o.confirm !== `apply-pr ${n}`) throw new Error(`Expected confirm: apply-pr ${n}`);
  if (o.mode !== "generate" && (o.source || o.sha || o.asOf || o.prJson || (o.mode === "apply-pr" && o.body !== undefined))) throw new Error("This mode requires the live PR");
  if (o.sha !== undefined && !/^[0-9a-f]{4,40}$/i.test(o.sha)) throw new Error("Expected a commit SHA");
  const source = o.source ?? url;
  if (source !== url && (!isAbsolute(source) || /^[/\\]{2}/.test(source) || !statSync(source).isDirectory())) throw new Error("Expected a local repository or the CRF URL");
  const py = python();
  if (!py) throw new Error("Python 3.11+ not found: set ENFUSION_PYTHON");
  if (linkOnPath(tmpdir())) throw new Error("Temp folder is on a link");
  const dir = mkdtempSync(join(tmpdir(), "crf-synopsis-"));
  let failure: unknown;
  try {
    const hooks = join(dir, "hooks");
    mkdirSync(hooks);
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GH_|GITHUB_)/i.test(k))),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1",
      GIT_ALLOW_PROTOCOL: "https", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: hooks,
      GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false" };
    const call = async (cmd: string, args: string[], label: string, e: NodeJS.ProcessEnv) => {
      let r: Awaited<ReturnType<Runner>>;
      try { r = await runner(cmd, args, dir, e); }
      catch { throw new Error(`Could not run ${cmd} ${label}`); }
      if (r.code) {
        let detail = cmd === "gh" ? (r.stderr ?? "").trim().replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+|(?:Bearer|Basic|token)\s+[^\s,;]+/gi, "[redacted]") : "";
        for (const v of Object.values(e).filter((s): s is string => !!s).sort((a,b)=>b.length-a.length)) detail = detail.replaceAll(v,"[redacted]");
        throw new Error(`${cmd} ${label} failed (exit ${r.code})${detail ? `: ${detail}` : ""}`);
      }
      return r.stdout;
    };
    const git = (args: string[], local = false) => call("git", ["-c", `core.hooksPath=${hooks}`, "-c", "core.fsmonitor=false",
      "-c", "core.symlinks=false", ...(local ? ["-c", "protocol.file.allow=always"] : []), ...args], args[0] === "-C" ? [args[1],args[2],...(args[2] === "fetch" ? args.slice(-1) : [])].join(" ") : `${args[0]} ${args.at(-1)}`,
      local ? { ...env, GIT_ALLOW_PROTOCOL: "file" } : env);
    const gh = (...args: string[]) => call("gh", args, args.slice(0, 2).join(" "), { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" });
    const getPr = async () => JSON.parse(await gh("api", `repos/${repo}/pulls/${n}`)) as {
      head: { sha: string }; base: { sha: string }; state: string; merged_at: string | null; merge_commit_sha: string | null; title: string; body: string | null; user: { login: string };
    };
    const pr = n === undefined ? null : await getPr();
    const requireOpen = (p: NonNullable<typeof pr>) => {
      if (p.state !== "open" || p.merged_at) throw new Error("Cannot apply to a closed or merged PR");
    };
    if (o.mode === "apply-pr") requireOpen(pr!);
    if (pr && !full(pr.head.sha)) throw new Error("Invalid PR head SHA");
    const sha = o.sha ?? pr?.head.sha;
    if (!sha) throw new Error("Expected sha or prNumber");
    if (pr?.merged_at && !full(pr.merge_commit_sha)) throw new Error("Invalid merge commit SHA");
    const asOf = o.asOf ?? (pr?.merged_at ? { mergedAt: pr.merged_at, baseSha: pr.base.sha } : null);
    if (asOf && (!full(asOf.baseSha) || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(asOf.mergedAt))) throw new Error("Invalid merge date or base SHA");
    const data = o.prJson ?? { title: pr?.title ?? "", body: o.body ?? pr?.body ?? "", author: { login: pr?.user.login ?? "" } };
    for (const [name, remote] of [["trusted", url], ["COALITION-Lobby", "https://github.com/CoalitionArma/COALITION-Lobby.git"]]) {
      await git(["clone", "--no-checkout", "--filter=blob:none", "--single-branch", "-b", "release", ...(asOf ? [] : ["--depth=1"]), remote, name]);
      if (name === "trusted") await git(["-C", name, "sparse-checkout", "set", "Tools/Validation"]);
      const rev = !asOf ? "release" : name === "trusted" && pr?.merged_at
        ? (await git(["-C", name, "rev-parse", `${pr.merge_commit_sha}^1`])).trim()
        : (await git(["-C", name, "rev-list", "-1", `--before=${asOf.mergedAt}`, "release"])).trim();
      if (asOf && !full(rev)) throw new Error(`No ${name} release before merge`);
      await git(["-C", name, "checkout", "--detach", rev]);
    }
    await git(["clone", "--no-checkout", ...(source === url ? ["--filter=blob:none"] : ["--no-local"]), "--", source === url ? url : resolve(source), "pr"], source !== url);
    if (pr && source === url) await git(["-C", "pr", "fetch", "--no-tags", url, `refs/pull/${n}/head`]);
    await git(["-C", "pr", "checkout", "--detach", sha]);
    await git(["-C", "pr", "fetch", "--no-tags", url, "+refs/heads/release:refs/remotes/base/release"]);
    if (asOf) await git(["-C", "pr", "update-ref", "refs/remotes/base/release", asOf.baseSha]);
    const rev = async (folder: string, ref: string) => (await git(["-C", folder, "rev-parse", ref])).trim();
    const shas = { trusted: await rev("trusted", "HEAD"), lobby: await rev("COALITION-Lobby", "HEAD"), base: await rev("pr", "base/release"), pr: await rev("pr", "HEAD") };
    writeFileSync(join(dir, "pr.json"), JSON.stringify(data), "utf8");
    const { code, stdout } = await runner(py.cmd, [...py.args, "-I", "-B", "-X", "utf8", "trusted/Tools/Validation/mission_synopsis.py",
      ...CI_SYNOPSIS_ARGS, "--pr-json", "pr.json", "--out-dir", "out"], dir, env);
    const read = (file: string) => existsSync(join(dir, "out", file)) ? readFileSync(join(dir, "out", file), "utf8") : null;
    const body = read("body.md"), title = read("title.txt"), summary = read("summary.md");
    const checks = block(body ?? data.body, "CHECKS"), synopsis = block(body ?? data.body, "SYNOPSIS");
    const expectedTitle = summary && /^Title: `(.+)`\r?$/m.exec(summary)?.[1];
    const reason = code ? `script exited ${code}` : !summary ? stdout.trim() || "nothing to do" : !expectedTitle || !synopsis ? "no mission .conf or synopsis" : !checks ? "no checks block" : null;
    const result = { built: !reason, reason, body, title, summary, checks, synopsis, isNew: /^World: `.+` \(new\)\r?$/m.test(summary ?? ""),
      checkRows: [...(checks ?? "").matchAll(/^- \[([x ])\] (.+)$/gm)].map(m => ({ ok: m[1] === "x", text: m[2] })),
      stdout, exitCode: code, shas, mergeCommit: pr?.merged_at ? pr.merge_commit_sha : null, python: py.version, basis: asOf ? "as of merge" : "live release" };
    if (o.mode === "generate") return result;
    if (o.mode === "apply-pr") {
      if (reason || !checks || !synopsis) throw new Error(`Not built: ${reason}`);
      if (!body && !title) return { ...result, action: "nothing to apply" };
      const applied = lf(body ?? data.body);
      if (body !== null) {
        const expected = allowedBody(lf(data.body), lf(checks), lf(synopsis));
        if (expected !== applied) throw new Error(`Hand-written text would change: ${difference(expected, applied)}`);
      }
      const current = await getPr();
      requireOpen(current);
      if (current.body !== pr!.body || current.title !== data.title || current.head.sha !== sha) throw new Error("PR changed during generation; retry");
      writeFileSync(join(dir, "apply.md"), applied, "utf8");
      await gh("pr", "edit", String(n), "-R", repo, "--body-file", join(dir, "apply.md"), ...(title ? ["--title", title] : []));
      const after = await getPr();
      return { ...result, action: "applied", blocksMatch: ["CHECKS", "SYNOPSIS"].every(k => block(lf(after.body ?? ""), k) === block(lf(body ?? data.body), k)) };
    }
    const rows: { name: string; pass: boolean; detail: string }[] = [];
    const row = (name: string, pass: boolean, detail: string) => rows.push({ name, pass, detail });
    const input = lf(data.body), oldChecks = block(input, "CHECKS"), oldSynopsis = block(input, "SYNOPSIS");
    const markers = !!oldChecks && !!oldSynopsis && !oldChecks.includes(marker("SYNOPSIS", "START")) && !oldSynopsis.includes(marker("CHECKS", "START"));
    row("Markers", markers, markers ? "four ordered markers" : "missing, duplicated or misordered markers");
    for (const [name, a, b] of [["Checks content", oldChecks, checks], ["Synopsis content", oldSynopsis, synopsis]] as const) {
      row(name, !reason && !!a && !!b && a === lf(b), reason || (!a || !b ? "missing block" : difference(a, lf(b))));
    }
    row("Title", !reason && (!result.isNew || data.title.trim() === expectedTitle?.trim()), reason || (result.isNew ? `expected ${expectedTitle}` : "title not managed (world not new)"));
    const runs = JSON.parse(await gh("api", `repos/${repo}/actions/workflows/mission-pr.yml/runs?head_sha=${pr!.head.sha}`)).workflow_runs as {head_sha: string; created_at: string; conclusion: string | null}[];
    const newest = runs.filter(r => r.head_sha === pr!.head.sha).sort((a,b) => b.created_at.localeCompare(a.created_at))[0];
    row("Mission PR run", newest?.conclusion === "success", newest ? newest.conclusion ?? "still running" : "no run");
    const factions = section(input, "Faction(s):").split("\n");
    const missing = sides(synopsis ?? "").filter(s => !factions.some(line => line.startsWith(`${s} - `) && line.slice(s.length + 3).trim() && !line.includes("(EX.")));
    row("Faction lines", !reason && !missing.length, reason || (missing.length ? `missing: ${missing.join(", ")}` : "all slotted sides named"));
    const obj = section(input, "Objectives/Win Conditions:").split("\n").some(l => l.trim() && l.trim() !== "<mission objectives>");
    row("Objectives", obj, obj ? "objectives filled" : "missing objectives");
    const shot = /(?:!\[[^\]]*\]\(https:\/\/github\.com\/user-attachments\/[^\s)]+\)|<img\b[^>]*?\ssrc=["']https:\/\/github\.com\/user-attachments\/[^"']+["'][^>]*>)/i.test(section(input, "Mission Briefing Screenshot:"));
    row("Briefing screenshot", shot, shot ? "attachment image" : "missing attachment image");
    const base = (await git(["-C", "pr", "merge-base", "base/release", "HEAD"])).trim();
    const deps = async (ref: string): Promise<string[]> => ((await git(["-C", "pr", "show", `${ref}:addon.gproj`])).match(/\bDependencies\s*\{([^}]*)\}/)?.[1] ?? "").toUpperCase().match(/\b[A-F0-9]{16}\b/g) ?? [];
    const previous = await deps(base), added = (await deps("HEAD")).filter(g => !previous.includes(g));
    const links = section(input, "Links to Added Mods").toUpperCase(), absent = added.filter(g => !links.includes(g));
    row("Added mods", !absent.length, absent.length ? `missing: ${absent.join(", ")}` : added.length ? "added GUIDs linked" : "no mods added");
    return { ...result, pass: rows.every(r => r.pass), rows };
  } catch (e) {
    failure = e;
    throw e;
  } finally {
    try {
      if (linkOnPath(dir)) throw new Error("Cleanup refused: link on path");
      inspectTree(dir);
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (e) {
      throw new Error(`${failure ? `${String(failure)}; ` : ""}${String(e)}; work folder left at ${dir}`);
    }
  }
}
