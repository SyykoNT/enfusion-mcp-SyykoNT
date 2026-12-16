import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CONTROL_ACTIONS } from "../controls/actions.js";

const OFF = "Acting on Workbench controls is turned off in this version: wb_control_action refuses every action. Use wb_controls to see the controls and their verdicts. Nothing was changed.";

const SHAPE = z.object({
  id: z.string().describe("A control id from wb_controls. Not looked up while acting is off."),
  action: z.enum(CONTROL_ACTIONS).describe("The action asked for."),
  value: z.string().max(1024).optional().describe("The text for set_text, at most 1,024 characters; required with set_text and refused with any other action."),
});

const INPUT = Object.assign(
  SHAPE.superRefine(({ action, value }, ctx) => {
    if ((value !== undefined) !== (action === "set_text")) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["value"], message: '"value" is required with set_text and not allowed with any other action' });
  }),
  { shape: SHAPE.shape }
);

export function registerWbControlAction(server: McpServer): void {
  server.registerTool(
    "wb_control_action",
    {
      description:
        "Acting on Workbench controls is turned off in this version: this tool refuses every action and reads nothing. Use wb_controls to see the controls and their verdicts.",
      inputSchema: INPUT,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async () => ({ content: [{ type: "text" as const, text: OFF }], isError: true })
  );
}
