import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { prSynopsis } from "../coalition/pr-synopsis.js";

export function registerPrSynopsis(server: McpServer) {
  server.registerTool("coalition_pr_synopsis", {
    description: "Generate the CRF mission synopsis or verify a pull request against the Mission PR workflow. apply-pr: Edits a live Coalition pull request. Run only when the user has said go for this PR in this conversation.",
    inputSchema: {
      mode: z.enum(["generate", "verify-pr", "apply-pr"]), source: z.string().optional(), sha: z.string().optional(),
      prNumber: z.number().int().positive().optional(), body: z.string().optional(), confirm: z.string().optional(),
      asOf: z.object({ mergedAt: z.string(), baseSha: z.string() }).optional(),
      prJson: z.object({ body: z.string(), title: z.string(), author: z.object({ login: z.string() }) }).optional(),
    },
  }, async options => {
    try {
      const result = await prSynopsis(options);
      const text = "rows" in result && result.rows ? [`Overall: ${result.pass ? "PASS" : "FAIL"}`, ...result.rows.map(r => `${r.name}: ${r.pass ? "PASS" : "FAIL"} ${r.detail}`),
        `${result.basis}: ${JSON.stringify(result.shas)}`].join("\n") : JSON.stringify(result, null, 2);
      return { content: [{ type: "text", text }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
    }
  });
}
