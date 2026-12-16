import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { TOOL_TABLE } from "../dist/http/allowlist.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));
let commit = "unknown";
try {
  const git = (...args) => execFileSync("git", args, { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  commit = git("rev-parse", "--short", "HEAD") || commit;
  if (commit !== "unknown" && git("status", "--porcelain")) commit += "-dirty";
} catch {}

const dist = new URL("../dist/", import.meta.url);
mkdirSync(dist, { recursive: true });
const tools = TOOL_TABLE.map(({ name, lane, writes }) => [name, lane === "lifted" ? `lifted: ${writes}` : lane])
  .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
writeFileSync(new URL("build-info.json", dist), JSON.stringify({ version, commit, builtAt: new Date().toISOString(), tools }, null, 2) + "\n");
