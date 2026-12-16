import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { WorkbenchClient } from "../workbench/client.js";
import { flag } from "../workbench/protocol.js";
import { formatConnectionStatus, ensureMode } from "../workbench/status.js";
import { laneActingRefusal } from "../utils/lane-acting.js";
import { isDialogWindow, isModal } from "../dialogs/model.js";
import { defaultDeps, dialogsAction, type DialogsConfig, type DialogsDeps } from "./wb-dialogs.js";
import { isUnsure, type WinInfo } from "../watchdog/signals.js";

const BLOCKED_MENU_PREFIXES = ["file,close", "file,new", "file,exit", "file,quit"];

export const POLL_MS = 250;
export const BUDGET_MS = 3000;
export const MIN_LIST_MS = 1000;

export interface ModalDeps {
  ownership: DialogsDeps["ownership"];
  helper: DialogsDeps["helper"] & { foreground?: () => Promise<unknown> };
  processInfo: DialogsDeps["processInfo"];
  images: DialogsDeps["images"];
  ctx: DialogsDeps["ctx"];
  pollMs: number;
  budgetMs: number;
}

export const modalDeps = (config: DialogsConfig): ModalDeps => ({ ...defaultDeps(config), pollMs: POLL_MS, budgetMs: BUDGET_MS });

const modalsOf = (wins: WinInfo[]) => wins.filter((w) => isDialogWindow(w, "workbench", wins) && isModal(w, wins));

const listing = async (client: WorkbenchClient, deps: ModalDeps, own: Awaited<ReturnType<ModalDeps["ownership"]>>, since: number) =>
  (await dialogsAction({ includeCrashReporter: false }, client.port, { ...deps, ownership: async () => own, capMs: Math.max(MIN_LIST_MS, deps.budgetMs - (Date.now() - since)) })).text;

interface Watch {
  stopped: boolean;
  why?: string;
}

async function modalAppears(deps: ModalDeps, pid: number, watch: Watch, seen: Set<number>, created?: number): Promise<boolean | "unread"> {
  try {
    while (!watch.stopped) {
      await new Promise((done) => setTimeout(done, deps.pollMs));
      if (watch.stopped) return false;
      const r = await deps.helper.windows(pid, false, created);
      if (watch.stopped) return false;
      if ("unavailable" in r) return (watch.why = r.unavailable), false;
      if (r.wins.some(isUnsure)) return "unread";
      if (modalsOf(r.wins).some((w) => !seen.has(w.hwnd))) return true;
    }
  } catch (e) {
    watch.why = e instanceof Error ? e.message : String(e);
  }
  return false;
}

export function registerWbExecuteAction(server: McpServer, client: WorkbenchClient, config: DialogsConfig, deps: ModalDeps = modalDeps(config)): void {
  server.registerTool(
    "wb_execute_action",
    {
      description:
        "Execute any Workbench menu action by its menu path. Use comma-separated path segments to identify the action (e.g., 'Game,Exit game' in WorldEditor). " +
        "Some destructive actions (File,Close; File,New; File,Exit) are blocked for safety, and so is File,Save in the World Editor (use wb_save). " +
        "Actions outside the World Editor, and World Editor Plugins menus, run with no world open; a plugin may open a dialog that waits for the user. " +
        "When the action opens a modal dialog the call returns within about 3 s of the call with that dialog listed as wb_dialogs lists it; a modal that is already open refuses the action before it is sent.",
      inputSchema: {
        menuPath: z
          .string()
          .describe(
            "Comma-separated menu path (e.g., 'Game,Exit game', 'Edit,Undo')"
          ),
        module: z
          .enum(["WorldEditor", "ScriptEditor", "ResourceManager", "AnimEditor", "ParticleEditor", "BehaviorEditor", "AudioEditor", "LocalizationEditor"])
          .default("WorldEditor")
          .describe("Workbench module whose menu holds the action (default WorldEditor)"),
      },
    },
    async ({ menuPath, module }) => {
      const held = laneActingRefusal(client, "wb_execute_action");
      if (held) return { content: [{ type: "text" as const, text: held }], isError: true };
      let watchNote = "";
      const since = Date.now();
      try {
        const normalizedPath = menuPath.split(",").map((s) => s.trim()).join(",").toLowerCase();
        const isWorldSave = (module || "WorldEditor") === "WorldEditor" && normalizedPath.startsWith("file,save");
        if (isWorldSave || BLOCKED_MENU_PREFIXES.some((p) => normalizedPath.startsWith(p))) {
          const hint = isWorldSave
            ? " Use wb_save: it refuses unnamed worlds and prefab edit mode, which open a blocking \"Save world as\" dialog."
            : " Perform it manually in Workbench.";
          return {
            content: [{ type: "text" as const, text: `**Blocked:** "${menuPath}" cannot be executed via this tool.${hint}${formatConnectionStatus(client)}` }],
          };
        }

        let watchPid: number | undefined;
        let seen = new Set<number>();
        void deps.helper.foreground?.().catch(() => undefined);
        const own = await deps.ownership(client.port).catch(() => undefined);
        if (own && own.state !== "none") {
          if (own.pid === undefined) watchNote = `\nnote: the modal watch did not run: the Workbench on port ${client.port} cannot be named (${own.why})`;
          else {
            const before = await deps.helper.windows(own.pid, false, own.proc?.created).catch((e) => ({ unavailable: e instanceof Error ? e.message : String(e) }));
            if ("unavailable" in before) watchNote = `\nnote: the modal watch did not run: ${before.unavailable}`;
            else if (before.wins.some(isUnsure)) return { content: [{ type: "text" as const, text: "**Action not sent**: a window of the Workbench could not be read as its own, so a modal dialog cannot be ruled out; nothing was sent" }], isError: true };
            else if (modalsOf(before.wins).length) {
              return {
                content: [
                  {
                    type: "text" as const,
                    text: `**Action not sent**: a modal dialog is already open in Workbench, so "${menuPath}" would only time out. Answer it in Workbench, then repeat the action.\n${await listing(client, deps, own, since)}${formatConnectionStatus(client)}`,
                  },
                ],
                isError: true,
              };
            } else {
              watchPid = own.pid;
              seen = new Set(before.wins.map((w) => w.hwnd));
            }
          }
        }

        const needsNoWorld = (module || "WorldEditor") !== "WorldEditor" || normalizedPath.startsWith("plugins,");
        const modeErr = await ensureMode(client, "edit", `execute menu action "${menuPath}"`, needsNoWorld);
        if (modeErr) {
          return { content: [{ type: "text" as const, text: modeErr + formatConnectionStatus(client) }], isError: true };
        }

        const abort = { aborted: false, written: false };
        const sent = client.call<Record<string, unknown>>("EMCP_WB_ExecuteAction", { menuPath, module }, { abort });
        const watch: Watch = { stopped: false };
        const modal = watchPid === undefined ? undefined : modalAppears(deps, watchPid, watch, seen, own?.proc?.created).then<Record<string, unknown> | "modal">((hit) => hit === "unread" ? ((abort.aborted = !abort.written), {}) : hit ? "modal" : new Promise<never>(() => undefined));
        let result: Record<string, unknown> | "modal";
        try {
          result = await Promise.race(modal ? [sent, modal] : [sent]);
        } finally {
          watch.stopped = true;
          if (watch.why) watchNote = `\nnote: the modal watch stopped: ${watch.why}`;
        }
        if (result === "modal" && !abort.written) {
          abort.aborted = true;
          return {
            content: [{ type: "text" as const, text: `**Action not sent**: a modal dialog opened in Workbench before "${menuPath}" was sent. Answer it in Workbench, then repeat the action.\n${await listing(client, deps, own!, since)}${formatConnectionStatus(client)}` }],
            isError: true,
          };
        }
        if (result === "modal") {
          return {
            content: [
              {
                type: "text" as const,
                text: `**Action opened a modal dialog**\n\nMenu path: ${menuPath}\nThe action is still waiting for the dialog, so its result is not known. Answer the dialog in Workbench and check the state before repeating the action.\n${await listing(client, deps, own!, since)}${formatConnectionStatus(client)}`,
              },
            ],
          };
        }
        const executed = flag(result.executed);
        if (executed !== true) {
          const message = executed === false
            ? `**Action not executed**: ${module} has no enabled menu item "${menuPath}".`
            : `**Action result unread**: check the state of "${menuPath}" before repeating the action.`;
          return {
            content: [{ type: "text" as const, text: message + watchNote + formatConnectionStatus(client) }],
            isError: true,
          };
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `**Action Executed**\n\nMenu path: ${menuPath}${result.message ? `\n${result.message}` : ""}${result.result ? `\nResult: ${JSON.stringify(result.result)}` : ""}${watchNote}${formatConnectionStatus(client)}`,
            },
          ],
        };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error executing action "${menuPath}": ${msg}${watchNote}${formatConnectionStatus(client)}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
