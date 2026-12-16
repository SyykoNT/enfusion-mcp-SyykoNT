import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cli } from "../../src/coalition/pr-synopsis-cli.js";
import { CI_SYNOPSIS_ARGS, prSynopsis, repo, type Options, type Runner } from "../../src/coalition/pr-synopsis.js";
import { rmSync } from "../helpers/rm-tree.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { loadConfig } from "../../src/config.js";
import { registerTools } from "../../src/server.js";

const sha = "a".repeat(40), base = "b".repeat(40), guid = "0123456789ABCDEF";
const checks = "<!-- CRF_CHECKS_START -->\n" + ["file", "config", "markers", "briefing", "sides"].map((v,i) => `- [${i ? "x" : " "}] ${v}`).join("\n") + "\n<!-- CRF_CHECKS_END -->";
const synopsis = "<!-- CRF_SYNOPSIS_START -->\n## Slotting - EAST (2 slots)\n<!-- CRF_SYNOPSIS_END -->";
const body = `**Automated Checks:**\n\n${checks}\n\n**Faction(s):**\nEAST - unité\n**Objectives/Win Conditions:**\nHold.\n**Mission Briefing Screenshot:**\n![map](https://github.com/user-attachments/map)\n**Links to Added Mods**\n${guid.toLowerCase()}\n**Mission Synopsis:**\n\n${synopsis}\n`;
const summary = "World: `Map.ent` (new)\nTitle: `New World`\n";
const py = () => ({ cmd: "python", args: ["-3"], version: "3.14.2" });
function fixture() {
  const pr = { head: { sha }, base: { sha: base }, body, title: "New World", user: { login: "tester" }, state: "open", merge_commit_sha: "c".repeat(40), merged_at: null as string | null };
  const files: Record<string,string> = { "summary.md": summary };
  const state = { pr, files, code: 0, stdout: "ok", conclusion: "success" as string | null, hasRun: true, added: true, fail: "", dir: "", applyBytes: Buffer.alloc(0) as Buffer, prBytes: Buffer.alloc(0) as Buffer };
  const calls: { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }[] = [];
  const runner: Runner = async (cmd,args,cwd,env) => {
    calls.push({cmd,args,cwd,env}); state.dir = cwd;
    const ok = (stdout = "") => ({code: 0, stdout});
    if (state.fail === cmd) return {code: 2, stdout: "secret should not be logged"};
    if (cmd === "git") {
      if (args.includes("rev-list") || args.includes("rev-parse") || args.includes("merge-base")) return ok(base);
      if (args.includes("show")) return ok(`Dependencies { "${state.added && args.at(-1) === "HEAD:addon.gproj" ? guid : ""}" }`);
      return ok();
    }
    if (cmd === "gh") {
      if (args[0] === "pr") {
        state.applyBytes = readFileSync(args[args.indexOf("--body-file")+1]);
        pr.body = state.applyBytes.toString(); if (args.includes("--title")) pr.title = args.at(-1)!;
        return ok();
      }
      if (args[1].includes("/actions/")) return ok(JSON.stringify({workflow_runs: [
        {head_sha: base, created_at: "2027", conclusion: "wrong head"},
        ...(state.hasRun ? [{head_sha: sha, created_at: "2025", conclusion: "old"}, {head_sha: sha, created_at: "2026", conclusion: state.conclusion}] : []),
      ]}));
      return ok(JSON.stringify(pr));
    }
    expect(cmd).toBe("python");
    state.prBytes = readFileSync(join(cwd, "pr.json"));
    mkdirSync(join(cwd,"out"));
    for (const [name,value] of Object.entries(files)) writeFileSync(join(cwd,"out",name), value);
    return { code: state.code, stdout: state.stdout };
  };
  const run = (opts: Partial<Options> = {}) => prSynopsis({mode:"verify-pr", prNumber:7, ...opts},runner,py);
  return { run, calls, state, runner };
}
const generate: Options = {mode:"generate", sha};
const apply: Options = {mode:"apply-pr", prNumber:7, confirm:"apply-pr 7"};
it.each([false,true])("registers only with coalition tools enabled: %s", enabled => {
  const server = new McpServer({name:"test",version:"0"});
  const registered = vi.spyOn(server,"registerTool");
  registerTools(server,{...loadConfig(),coalitionTools:enabled});
  const def = registered.mock.calls.find(c=>c[0]==="coalition_pr_synopsis")?.[1];
  if (!enabled) expect(def).toBeUndefined();
  else expect(def).toMatchObject({description:expect.stringContaining("has said go for this PR in this conversation.")});
});
it("runs the CI arguments in a new folder, never writing a local source", async () => {
  const f = fixture();
  f.state.files["body.md"] = body;
  const r = await prSynopsis({...generate, source:tmpdir()},f.runner,py);
  expect(r).toMatchObject({built:true, reason:null, body, title:null, summary, checks, synopsis, exitCode:0, stdout:"ok", isNew:true, shas:{base,trusted:base,lobby:base,pr:base}, python:"3.14.2"});
  expect(r.checkRows).toHaveLength(5); expect(r.checkRows[0]).toEqual({ok:false,text:"file"});
  expect(f.state.prBytes).toEqual(Buffer.from('{"title":"","body":"","author":{"login":""}}'));
  const calls = f.calls.filter(c => c.cmd === "git").map(c => {
    const local = c.args.includes("--no-local");
    expect(c.cwd).toBe(f.state.dir);
    expect(c.env).toMatchObject({GIT_TERMINAL_PROMPT:"0", GIT_LFS_SKIP_SMUDGE:"1"});
    const flags = ["-c",`core.hooksPath=${join(c.cwd,"hooks")}`,"-c","core.fsmonitor=false","-c","core.symlinks=false",...(local?["-c","protocol.file.allow=always"]:[])];
    expect(c.args.slice(0,flags.length)).toEqual(flags);
    return c.args.slice(flags.length);
  });
  expect(calls).toContainEqual(["clone","--no-checkout","--no-local","--",tmpdir(),"pr"]);
  for (const name of ["trusted","COALITION-Lobby"]) expect(calls.find(a => a[0] === "clone" && a.at(-1) === name)).toContain("--depth=1");
  expect(calls).toContainEqual(["-C","pr","checkout","--detach",sha]);
  expect(calls).toContainEqual(["-C","pr","fetch","--no-tags",`https://github.com/${repo}.git`,"+refs/heads/release:refs/remotes/base/release"]);
  expect(f.calls.at(-1)?.args).toEqual(["-3","-I","-B","-X","utf8","trusted/Tools/Validation/mission_synopsis.py","--root","pr","--project","COALITION-Lobby","--base-ref","base/release","--pr-json","pr.json","--out-dir","out"]);
  expect(CI_SYNOPSIS_ARGS).toEqual(["--root", "pr", "--project", "COALITION-Lobby", "--base-ref", "base/release"]);
  expect(existsSync(f.state.dir)).toBe(false);
});
it.each(["No world changed - nothing to do", "No COA_Lobby entity - nothing to do", "no mission .conf", "script exited 2"])("not built: %s", async reason => {
  const f = fixture();
  if (reason.startsWith("No")) { delete f.state.files["summary.md"]; f.state.stdout = reason; }
  else if (reason.startsWith("script")) f.state.code = 2;
  else f.state.files["summary.md"] = "World: `Map.ent`";
  const r = await f.run();
  expect(r.built).toBe(false); expect(r.reason).toContain(reason); expect(r).toHaveProperty("pass",false);
  for (const name of ["Checks content","Synopsis content"]) expect("rows" in r && r.rows).toContainEqual({name,pass:false,detail:r.reason});
  await expect(f.run(apply)).rejects.toThrow("Not built"); expect(f.calls.some(c=>c.args[0]==="pr")).toBe(false);
});
it.each([
  ["current",body,"Markers",true], ["unix compare",body.replaceAll("\n","\r\n"),"Checks content",true],
  ["missing",body.replace(checks,""),"Markers",false], ["missing",body.replace(checks,""),"Checks content",false],
  ["missing",body.replace(synopsis,""),"Synopsis content",false], ["double",body+checks,"Markers",false],
  ["reverse",body.replace(checks,checks.split("\n").reverse().join("\n")),"Markers",false],
  ["interleaved",body.replace(synopsis,"").replace("<!-- CRF_CHECKS_END -->",synopsis + "\n<!-- CRF_CHECKS_END -->"),"Markers",false],
  ["stale",body.replace("config","stale"),"Checks content",false], ["stale",body.replace("2 slots","1 slot"),"Synopsis content",false],
  ["filled",body,"Faction lines",true], ["placeholder",body.replace("unité","(EX. test)"),"Faction lines",false],
  ["missing",body.replace("EAST - unité",""),"Faction lines",false],
  ["filled",body,"Objectives",true], ["placeholder",body.replace("Hold.","<mission objectives>"),"Objectives",false], ["empty",body.replace("Hold.",""),"Objectives",false],
  ["valid",body,"Briefing screenshot",true], ["wrong host",body.replace("github.com/","elsewhere/"),"Briefing screenshot",false],
  ["html image",body.replace("![map](https://github.com/user-attachments/map)",'<img src="https://github.com/user-attachments/map">'),"Briefing screenshot",true],
  ["not image",body.replace("![map]","[map]"),"Briefing screenshot",false],
  ["linked",body,"Added mods",true], ["missing",body.replace(guid.toLowerCase(),""),"Added mods",false],
] as const)("%s: %s row %s", async (kind,text,name,pass) => {
  const f = fixture(); f.state.files["body.md"] = body;
  const r = await f.run({body:text});
  const row = "rows" in r && r.rows?.find(x=>x.name===name);
  expect(row).toMatchObject({pass});
  if (kind === "stale") expect(row && row.detail).toMatch(/^line \d+:/);
  if (!pass && name === "Faction lines") expect(row && row.detail).toContain("EAST");
  if (!pass && name === "Added mods") expect(row && row.detail).toContain(guid);
});
it.each(["success","startup_failure","action_required",null,"absent"])("workflow %s", async conclusion => {
  const f = fixture(); f.state.conclusion = conclusion; f.state.hasRun = conclusion !== "absent";
  const r = await f.run(); expect(r).toHaveProperty("pass",conclusion === "success");
  expect("rows" in r && r.rows).toContainEqual({name:"Mission PR run",pass:conclusion==="success",detail:conclusion === "absent" ? "no run" : conclusion ?? "still running"});
});
it("uses the merge base and release dates; existing worlds do not manage title", async () => {
  const f = fixture(); f.state.pr.merged_at="2026-12-01T01:02:03Z"; f.state.files["summary.md"]=summary.replace(" (new)",""); f.state.pr.title="older"; f.state.added=false;
  const r = await f.run(); expect(r).toMatchObject({basis:"as of merge",pass:true});
  const args = f.calls.map(c=>c.args.join(" "));
  expect(args.some(s=>s.endsWith(`-C trusted rev-parse ${f.state.pr.merge_commit_sha}^1`))).toBe(true);
  expect(args.some(s=>s.endsWith(`-C trusted checkout --detach ${base}`))).toBe(true);
  expect(args.some(s=>s.endsWith("-C COALITION-Lobby rev-list -1 --before=2026-12-01T01:02:03Z release"))).toBe(true);
  expect(args.filter(s=>s.includes(" clone ") && s.includes("--depth"))).toEqual([]);
  expect(args.some(s=>s.endsWith(`update-ref refs/remotes/base/release ${base}`))).toBe(true);
  expect("rows" in r && r.rows).toContainEqual({name:"Added mods",pass:true,detail:"no mods added"});
  f.state.files["summary.md"]=summary;
  expect(await f.run()).toHaveProperty("pass",false);
});
it.each([0,-1,0.5,"7",NaN])("rejects PR %s before calls", async n=>{
  const f=fixture(); await expect(f.run({prNumber:n as number})).rejects.toThrow("positive integer"); expect(f.calls).toHaveLength(0);
});
it("ignores surrounding whitespace on titles",async()=>{
  const f=fixture(); f.state.pr.title=" New World  "; expect(await f.run()).toHaveProperty("pass",true);
});
it.each([true,false])("refuses a closed PR, merged %s",async merged=>{
  const f=fixture(); if(merged) f.state.pr.merged_at="2026-12-01T01:02:03Z"; else f.state.pr.state="closed";
  await expect(f.run(apply)).rejects.toThrow("closed or merged"); expect(f.calls.some(c=>c.args[0]==="pr")).toBe(false);
});
it.each([true,false])("writes LF when only the %s output uses CRLF",async windows=>{
  const f=fixture(), stale=body.replace("config","old");
  f.state.pr.body=windows ? stale : stale.replaceAll("\n","\r\n");
  f.state.files["body.md"]=windows ? body.replaceAll("\n","\r\n") : body;
  expect(await f.run(apply)).toHaveProperty("blocksMatch",true);
  expect(f.state.applyBytes).toEqual(Buffer.from(body)); expect(f.calls.filter(c=>c.args[0]==="pr")).toHaveLength(1);
});
it("rejects a real change in a mixed-newline body",async()=>{
  const f=fixture(); f.state.pr.body=body.replace("\n","\r\n"); f.state.files["body.md"]=body.replace("Hold.","Move.").replaceAll("\n","\r\n");
  await expect(f.run(apply)).rejects.toThrow(/Hold\..*Move\./); expect(f.calls.some(c=>c.args[0]==="pr")).toBe(false);
});
it("refuses a concurrent PR change before edit",async()=>{
  const f=fixture(); f.state.files["title.txt"]="Updated";
  await expect(prSynopsis(apply,async (...args)=>{
    if(args[0]==="python") f.state.pr.body+="New comment";
    return f.runner(...args);
  },py)).rejects.toThrow("changed during generation"); expect(f.calls.some(c=>c.args[0]==="pr")).toBe(false);
});
it("rejects absent or inexact confirm before any call",async()=>{
  for(const confirm of [undefined,"apply-pr 8","apply-pr 7 "]) {
    const f=fixture(); await expect(f.run({...apply,confirm})).rejects.toThrow("confirm"); expect(f.calls).toHaveLength(0);
  }
});
it.each([false,true])("only fixed gh templates across all modes; title update %s",async(changeTitle)=>{
  const f=fixture();
  await f.run({mode:"generate"}); await f.run();
  f.state.pr.body=body.replace(checks,"<!-- Filled in automatically on every push -->").replace(synopsis,"<!-- Filled in automatically on every push -->");
  f.state.files["body.md"]=body;
  if(changeTitle) f.state.files["title.txt"]="Updated";
  const r=await f.run(apply);
  expect(r).toHaveProperty("blocksMatch",true);
  expect(f.state.applyBytes).toEqual(Buffer.from(body,"utf8"));
  const calls=f.calls.filter(c=>c.cmd==="gh").map(c=>c.args);
  const edit=["pr","edit","7","-R",repo,"--body-file",join(f.state.dir,"apply.md"),...(changeTitle?["--title","Updated"]:[])];
  expect(calls.filter(a=>a[0]!=="api")).toEqual([edit]);
  for(const a of calls.filter(a=>a[0]==="api")) expect([[`repos/${repo}/pulls/7`],[`repos/${repo}/actions/workflows/mission-pr.yml/runs?head_sha=${sha}`]]).toContainEqual(a.slice(1));
});
it("refuses changes to handwritten bytes and skips unchanged PRs", async()=>{
  const f=fixture(); expect(await f.run(apply)).toHaveProperty("action","nothing to apply");
  f.state.files["body.md"]=body.replace("unité","unit"); await expect(f.run(apply)).rejects.toThrow(/Hand-written.*unit/);
  expect(f.calls.some(c=>c.args[0]==="pr")).toBe(false);
});
it.each([["FIA",true],["my custom note",false]])("allows only an unused side's exact template text: %s",async(example,allowed)=>{
  const f=fixture();
  f.state.pr.body=body.replace("EAST - unité",`INDFOR - (EX. ${example}) - Attacking/Defending/NA\nINDFOR Assets:\nEAST - unité`);
  f.state.files["body.md"]=body;
  if(allowed) expect(await f.run(apply)).toHaveProperty("blocksMatch",true);
  else await expect(f.run(apply)).rejects.toThrow("Hand-written");
});
it.each(["gh","git"])("removes work after %s failure without echoing output",async cmd=>{
  const f=fixture(); f.state.fail=cmd; await expect(f.run()).rejects.toThrow(new RegExp(`^${cmd} .* failed \\(exit 2\\)$`)); expect(existsSync(f.state.dir)).toBe(false);
});
it("names a failed clone",async()=>{
  const f=fixture(); f.state.fail="git"; await expect(f.run()).rejects.toThrow("git clone trusted failed");
});
it("names the API path and redacts credentials from gh stderr",async()=>{
  vi.stubEnv("SYNOPSIS_TEST_SECRET","example-secret-value");
  try {
    await expect(prSynopsis(apply,async()=>({code:1,stdout:"",stderr:"denied ghp_exampleToken example-secret-value"}),py))
      .rejects.toThrow(`gh api repos/${repo}/pulls/7 failed (exit 1): denied [redacted] [redacted]`);
  } finally { vi.unstubAllEnvs(); }
});
it("cleanup refuses a junction without touching its target",async()=>{
  const target=mkdtempSync(join(tmpdir(),"target-"));writeFileSync(join(target,"keep"),"kept");let dir="";
  try {
    const result=prSynopsis(generate,async(_cmd,_args,cwd)=>{dir=cwd;symlinkSync(target,join(dir,"inside"),"junction");return {code:2,stdout:""};},py);
    await expect(result).rejects.toThrow(/git clone trusted failed .*Cleanup refused/);
    await expect(result).rejects.toThrow(`work folder left at ${dir}`);
    expect(readFileSync(join(target,"keep"),"utf8")).toBe("kept");
  } finally { if(dir && existsSync(join(dir,"inside"))) unlinkSync(join(dir,"inside")); if(dir) rmSync(dir,{recursive:true,force:true});rmSync(target,{recursive:true,force:true}); }
});
it("CLI: JSON success, not built, missing interpreter and invalid command",async()=>{
  const f=fixture(); const args=["generate","--source",tmpdir(),"--sha",sha,"--json"];
  const log=vi.spyOn(console,"log").mockImplementation(()=>{}), err=vi.spyOn(console,"error").mockImplementation(()=>{});
  try {
    const invoke=(o:Options)=>prSynopsis(o,f.runner,py);
    f.state.files["body.md"]=body;
    expect(await cli(args,invoke)).toBe(0);expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({built:true});
    f.state.code=2;expect(await cli(args,invoke)).toBe(1);
    expect(await cli(args,o=>prSynopsis(o,f.runner,()=>null))).toBe(2);expect(err).toHaveBeenCalledWith(expect.stringContaining("ENFUSION_PYTHON"));
    expect(await cli(["apply-pr"],invoke)).toBe(2);
  } finally {log.mockRestore();err.mockRestore();}
});
