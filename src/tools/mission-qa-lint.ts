import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { qaLint } from "../coalition/qa-lint.js";
import { LOBBY_READ_PATH_HELP } from "../utils/coalition-paths.js";

export function formatQaLint(result: Awaited<ReturnType<typeof qaLint>>, format: "markdown" | "json") {
  if (format === "json") return JSON.stringify(result, null, 2);
  const esc = (t: string) => t.replace(/[\\`*_[\]()!<>#|~]/g, "\\$&");
  if (result.isError) return esc(result.error.replace(/\r\n?/g, "\n")).replace(/^([ \t]*)([-=+])/gm, "$1\\$2").replace(/^([ \t]*\d{1,9})([.)])/gm, "$1\\$2");
  const one = (t: string) => esc(t.replace(/\s*[\r\n]+\s*/g, " "));
  const order = ["FAIL", "WARN", "INFO"];
  const findings = [...result.findings].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
  const h = result.header;
  return [
    "# Mission QA", "", `Clean: ${result.clean}`, `Head ${h.head} against base ${h.base}${h.world ? `, world ${one(h.world)}` : ""}; ${h.freshness}`, "",
    "## Findings", ...findings.map((f) => `- ${f.level} ${f.rule}${f.comparison ? ` ${f.comparison}` : ""} ${one(f.file)}${f.line ? `:${f.line}` : ""}: ${one(f.text)}`), "",
    "## Coverage", ...Object.entries(result.coverage).map(([rule, c]) =>
      `- ${rule}: ${c.state}${c.reasons.length ? ` (${c.reasons.length} reason${c.reasons.length > 1 ? "s" : ""}): ${c.reasons.slice(0, 3).map(one).join("; ")}` : ""}`),
    "", `Release corpus: ${result.corpus.length} commits. Use format "json" for every field.`,
  ].join("\n");
}

export function registerMissionQaLint(server: McpServer, config: Config) {
  server.registerTool("mission_qa_lint", {
    description: "Check Coalition mission changes against the local release fork point, offline and read-only: logging, per-frame work and timers, test code, modded classes, asset counts, GUID references, deleters, settings. Findings and incomplete checks are reported separately.",
    inputSchema: {
      head: z.string().optional().describe("Mission revision; defaults to HEAD."),
      base: z.string().optional().describe("Assert the derived base, or provide a base if no release ref exists."),
      world: z.string().optional().describe("World path in the commit, when the comparison changes more than one world."),
      crfPath: z.string().optional().describe("Main CRF clone in the project folder or guide Projects folder. For a linked worktree, use its main clone and pass head."),
      lobbyPath: z.string().optional().describe(LOBBY_READ_PATH_HELP),
      source: z.enum(["clone", "workshop"]).optional().describe("Requires a trusted git clone; Workshop copies cannot be linted."),
      prText: z.string().optional().describe("PR text containing side asset counts."),
      format: z.enum(["markdown", "json"]).default("markdown"),
    },
  }, async (args) => {
    const result = await qaLint(config, args);
    return { isError: result.isError, content: [{ type: "text", text: formatQaLint(result, args.format) }] };
  });
}
