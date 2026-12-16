import { dirname, join } from "node:path";
import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Config } from "../src/config.js";
import { pureCallMatches, qaLint, type QaArgs, type QaDependencyAudit, type QaInventory } from "../src/coalition/qa-lint.js";
import { QA_GET_GAME_BODY, QA_PURE_CALLS } from "../src/coalition/qa-rules.js";
import { sharedSearchEngine } from "../src/index/shared.js";
import { formatQaLint } from "../src/tools/mission-qa-lint.js";

const [crfPath, lobbyPath, gamePath, outputPrefix, workshopPath] = process.argv.slice(2);
if (!crfPath || !lobbyPath || !gamePath || !outputPrefix) {
  throw new Error("Usage: tsx scripts/mission-qa-lint-acceptance.ts <crf> <lobby> <game-data> <output-prefix> [workshop-cache]");
}
const config = { projectPath: dirname(crfPath), gamePath, workshopPath, workbenchPath: "", dataDir: fileURLToPath(new URL("../data", import.meta.url)) } as Config;
const utr = "c75c285ca1e8a8840bfba09cfa5e191645d4fb62";
const release = "a8406d4d05273b18691973d3277346daabadd258";
const corpus = ["a8406d4d", "c3d44286", "c6c7482c", "3ceca33c6", "5008937b2", "5a2b7452", "2e35f9df", "1e9a844d", "7d553346", "ee6e6e1cc"];
const workshopFiles = () => workshopPath ? readdirSync(workshopPath, { withFileTypes: true }).flatMap((dir) => {
  if (!dir.isDirectory() || dir.isSymbolicLink()) return [];
  const root = join(workshopPath, dir.name);
  return readdirSync(root).map((name) => {
    const stat = lstatSync(join(root, name));
    return [dir.name, name, stat.size, stat.mtimeMs];
  });
}).sort() : [];
async function run(label: string, args: QaArgs) {
  const start = performance.now();
  const inventory: QaInventory = [];
  const dependencyAudit: QaDependencyAudit = { members: [] };
  const result = await qaLint(config, { crfPath, lobbyPath, ...args }, undefined, inventory, dependencyAudit);
  const annotated = inventory.map((timer) => ({ ...timer, calls: timer.calls.map((call) => {
    const entry = call.source === "API" && QA_PURE_CALLS.find((row) => row.owner === call.owner && row.name === call.call.split(".").at(-1)) || undefined;
    return { ...call, evidence: call.evidence ?? entry?.evidence ?? (call.unresolved ? "unresolved edge" : call.globalBody ? "compare to vanilla GetGame body"
      : call.source === "API" && call.owner === "ScriptCallQueue" ? "queue scheduling" : call.source === "log" ? "global log API"
        : `unlisted: ${call.overloads?.some((m) => m.description?.trim()) ? "not admitted by the documented rows" : "no supported behavioral text or script walk"}`),
      writes: entry?.writes };
  }) }));
  const ms = Math.round(performance.now() - start);
  const q3cMs = Math.round(inventory.reduce((total, timer) => total + (timer.ms ?? 0), 0));
  console.log(`${label}: ${ms} ms ${result.isError ? result.error : `${result.findings.length} findings; Q3c timers ${q3cMs} ms`}`);
  return { label, ms, q3cMs, result, inventory: annotated, dependencyAudit };
}
const main = async () => {
  const before = workshopFiles();
  const index = sharedSearchEngine(config.dataDir);
  const api = QA_PURE_CALLS.map((row) => ({ owner: row.owner, method: row.name, writes: row.writes, valid: pureCallMatches(row, index.getClass(row.owner)) }));
  for (const row of api) console.log(`${row.valid ? "PASS" : "FAIL"} API ${row.owner}.${row.method}: writes ${row.writes.join(", ") || "none"}`);
  const d7 = await run("D7", { head: utr, base: release });
  const bodies = [...new Set(d7.inventory.flatMap((timer) => timer.calls).flatMap((call) => call.globalBody ? [call.globalBody] : []))];
  console.log(`GetGame: expected ${QA_GET_GAME_BODY}; resolved ${bodies.join("; ") || "unavailable"}`);
  writeFileSync(`${outputPrefix}-api.json`, JSON.stringify({ api, expectedGetGame: QA_GET_GAME_BODY, resolvedGetGame: bodies }, null, 2));
  writeFileSync(`${outputPrefix}-D7.json`, JSON.stringify(d7, null, 2));
  writeFileSync(`${outputPrefix}-D7.md`, formatQaLint(d7.result, "markdown") + "\n");
  const d8 = [];
  for (const [head, base] of [[utr], [utr, "e69878e6"], [release], [release, "a8406d4d^1"], [release, "c3d442860a3572637a0decbe6df8edd0ce644e1a"], [release, "a8406d4d~2"]]) {
    const row = await run(`D8 ${head} ${base ?? "(omitted)"}`, { head, base });
    d8.push(row.result.isError ? row : { ...row, result: row.result.header });
  }
  writeFileSync(`${outputPrefix}-D8.json`, JSON.stringify(d8, null, 2));
  const start = performance.now();
  const d9 = [];
  for (const head of corpus) d9.push(await run(`D9 ${head}`, { head, base: `${head}^1` }));
  writeFileSync(`${outputPrefix}-D9.json`, JSON.stringify({ ms: Math.round(performance.now() - start), missions: d9 }, null, 2));
  const d10 = [await run("D10 CROSSROADS", { head: "29a9c3219", base: "29a9c3219^1" }), await run("D10 interim", { head: "371f7127", base: release })];
  writeFileSync(`${outputPrefix}-D10.json`, JSON.stringify(d10, null, 2));
  if (!d7.result.isError) writeFileSync(`${outputPrefix}-D18.json`, JSON.stringify({
    ref: d7.result.header.head, corpus: d7.result.corpus, coverage: d7.result.coverage.Q9, findings: d7.result.findings.filter((f) => f.rule === "Q9"),
  }, null, 2));
  const after = workshopFiles();
  const unchanged = JSON.stringify(before) === JSON.stringify(after);
  writeFileSync(`${outputPrefix}-workshop.json`, JSON.stringify({ unchanged, before, after }, null, 2));
  console.log(`Workshop names, sizes and mtimes: ${unchanged ? "unchanged" : "changed"} (${before.length} observations before, ${after.length} after)`);
  if (!unchanged || api.some((row) => !row.valid) || !bodies.some((body) => body.replace(/\s+/g, "") === QA_GET_GAME_BODY.replace(/\s+/g, ""))) process.exitCode = 1;
};
main().catch((e) => { console.error(e); process.exitCode = 1; });
