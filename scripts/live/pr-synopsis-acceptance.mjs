import { execFileSync } from "node:child_process";
import { prSynopsis } from "../../dist/coalition/pr-synopsis.js";

const query = 'query { repository(owner:"CoalitionArma",name:"Coalition-Reforger-Framework"){pullRequest(number:1757){userContentEdits(first:30){nodes{editedAt diff}}}}}';
const history = JSON.parse(execFileSync("gh", ["api", "graphql", "-f", `query=${query}`], { encoding: "utf8" }));
const old = history.data.repository.pullRequest.userContentEdits.nodes.find(x => x.editedAt === "2026-12-04T06:49:13Z");
if (!old?.diff) throw new Error("First version not found");
for (const [prNumber, body] of [[1757, old.diff], [1757], [1755], [1752]]) {
  const r = await prSynopsis({ mode: "verify-pr", prNumber, body });
  console.log(`#${prNumber} ${body ? "first body" : "live body"}: ${r.pass ? "PASS" : "FAIL"}; Python ${r.python}; ${r.basis}; ${JSON.stringify(r.shas)}`);
  for (const row of r.rows) console.log(`${row.name}: ${row.pass ? "PASS" : "FAIL"} ${row.detail}`);
  if (r.mergeCommit) {
    console.log(`trusted ${r.shas.trusted} != merge ${r.mergeCommit}: ${r.shas.trusted !== r.mergeCommit ? "PASS" : "FAIL"}`);
    if (r.shas.trusted === r.mergeCommit) process.exitCode = 1;
  }
  if (body ? r.pass : prNumber === 1757 ? !r.rows.every(row => row.name === "Mission PR run" ? !row.pass && row.detail === "startup_failure" : row.pass)
    : !r.rows.slice(0, prNumber === 1755 ? 2 : 3).every(row => row.pass)) process.exitCode = 1;
}
