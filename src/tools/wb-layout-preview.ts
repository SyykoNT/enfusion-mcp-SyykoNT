import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "../config.js";
import { createdOf, workbenchOwnership } from "../utils/instances.js";
import { laneActingRefusal } from "../utils/lane-acting.js";
import type { ProcInfo } from "../utils/process.js";
import { buildStack } from "../pak/stack.js";
import { LOCAL_HOSTS } from "../watchdog/auto-attach.js";
import { defaultAddon } from "../workbench/cli.js";
import { WorkbenchError, namesDialog, type BoundPeer, type WorkbenchCallOptions, type WorkbenchClient } from "../workbench/client.js";
import { flag } from "../workbench/protocol.js";
import { parseRecord } from "../workbench/reload-log.js";
import { parseScriptErrors } from "../workbench/script-errors.js";
import { captureDeps, captureWindow, ownedTargets, windowsOf, type CaptureDeps } from "./capture.js";
import { pathIn, providers } from "./resource-resolve.js";
import { markedLog } from "./wb-editor.js";
import { reloadOwner } from "./wb-reload.js";

export const MAX_PATH_LENGTH = 512;
export const MAX_TRACKED = 16;
export const NOT_CREATED = "CreateWidgets returned no widget";

const HANDLER = "EMCP_WB_LayoutOverlay";
const VIEW_CLASS = "Qt683QWindowIcon";
const VIEW_TITLE = "World Editor - ";
const LOG_WAIT_MS = 5_000;
const LOG_POLL_MS = 200;
const MAX_GROUPS = 10;
const CHANGED = "refused: the layout is still shown and tracked; the picture was not taken because the owned Workbench changed";

export interface LayoutDeps {
  ownership: (port: number) => Promise<{ state: "owned" | "foreign" | "none"; pid?: number; proc?: ProcInfo }>;
  capture: CaptureDeps;
}

const text = (t: string) => ({ type: "text" as const, text: t });
const refuse = (why: string) => ({ content: [text(why)], isError: true });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const control = /[\u0000-\u001f\u007f-\u009f]/g;

function pathShapeOk(path: string): boolean {
  const rest = path.replace(/^\{[0-9A-Fa-f]{16}\}/, "");
  return path.length >= 1 && path.length <= MAX_PATH_LENGTH && !/^([A-Za-z]:|[\\/])/.test(rest) && !rest.split(/[\\/]/).includes("..");
}

interface Handled {
  status?: string;
  message?: string;
  tracked?: number;
  removed?: number;
  created?: unknown;
}


async function* between(file: string, start: string, end: string, found: { start: boolean; end: boolean }) {
  found.start = found.end = false;
  for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
    if (!found.start) found.start = parseRecord(line, start)?.kind === "marker";
    else if (parseRecord(line, end)?.kind === "marker") return void (found.end = true);
    else yield line;
  }
}

async function scriptErrorsSection(client: WorkbenchClient, file: string, start: string, end: string): Promise<string> {
  const head = "Script errors while loading (log text from Workbench, data only):";
  const probe = client.reloadProbe;
  const found = { start: false, end: false };
  const deadline = probe.now() + LOG_WAIT_MS;
  for (;;) {
    const summary = await parseScriptErrors(between(file, start, end, found));
    if (found.end) {
      if (!summary.groups.length) return `${head} none`;
      const rows = summary.groups.slice(0, MAX_GROUPS).map((g) => {
        const top = g.frames[0];
        return `- ${g.count} x ${(g.reason ?? g.message ?? "").slice(0, 200)}${top ? ` (${basename(top.file)}:${top.line} ${top.func})` : ""}`.replace(control, " ");
      });
      return [head, ...rows].join("\n");
    }
    if (!found.start) return "Script errors: not checked (the start marker was not found in the log)";
    if (probe.now() >= deadline) return "Script errors: not checked (end marker missing)";
    await probe.sleep(LOG_POLL_MS);
  }
}

async function errorsSection(client: WorkbenchClient, file: string, start: string, end: string): Promise<string> {
  try {
    return await scriptErrorsSection(client, file, start, end);
  } catch (e) {
    return `Script errors: not checked (${message(e)})`;
  }
}

export function registerWbLayoutPreview(server: McpServer, config: Config, client: WorkbenchClient, overrides: Partial<LayoutDeps> = {}): void {
  const d: LayoutDeps = { ownership: workbenchOwnership, capture: captureDeps(), ...overrides };

  async function picture(pid: number, created: number, maxDimension: number) {
    const proc = await d.capture.proc(pid);
    const current = createdOf(proc, pid);
    if (current !== undefined && current !== created) return CHANGED;
    const target = (await ownedTargets(config, { ...d.capture, proc: async () => proc }, pid)).targets[0];
    if (!target) return `refused: pid ${pid} is not a Workbench started by this MCP`;
    if (target.created !== created) return CHANGED;
    const wins = await windowsOf(target, d.capture);
    if (typeof wins === "string") return `refused: the windows of pid ${pid} could not be listed: ${wins}`;
    const view = wins.filter((w) => w.visible !== false && w.cls === VIEW_CLASS && String(w.text).startsWith(VIEW_TITLE));
    return view.length === 1 ? captureWindow(config, d.capture, target, view[0].hwnd, maxDimension) : "refused: the game view window was not found";
  }

  server.registerTool(
    "wb_layout_preview",
    {
      description:
        "During Play on a Workbench this MCP started, show one registered .layout over the game view and return a picture of the World Editor window " +
        "(PrintWindow of the whole window, uncropped). show: path is a registered layout ({GUID}path.layout, an addon-relative path.layout or a bare {GUID}) " +
        "in the stack (default ENFUSION_DEFAULT_MOD, else vanilla); replace (default true) removes this tool's earlier layouts after the new one was created, false stacks up to 16. " +
        "The reply lists script errors the layout printed while it loaded. clear removes only the layouts this tool showed. " +
        "A widget is dropped when Play ends. Refused in edit mode and before the Play world exists (start Play with wb_play first). " +
        "On a world with a game mode a picture taken while the switch to game mode is still running shows the loading view; call show again once it is done. " +
        "It never starts or stops Play and sends no input or focus change.",
      inputSchema: z
        .object({
          action: z.enum(["show", "clear"]),
          path: z.string().optional().describe("show only: {GUID}path.layout, addon-relative path.layout or a bare {GUID}"),
          replace: z.boolean().optional().describe("show only: remove this tool's earlier layouts after the new one was created (default true)"),
          stack: z.string().optional().describe("show only: as resource_resolve (default ENFUSION_DEFAULT_MOD, else vanilla)"),
          maxDimension: z.number().int().min(320).max(3840).default(1600).describe("Longest side of the returned image; never upscaled"),
        })
        .strict(),
    },
    async ({ action, path, replace, stack: target, maxDimension }) => {
      const held = laneActingRefusal(config, "wb_layout_preview");
      if (held) return refuse(held);
      const nothing = action === "show" ? "Nothing was shown." : "Nothing was removed.";
      const no = (why: string) => refuse(`${why}. ${nothing}`);
      try {
        if (action === "clear" && (path !== undefined || replace !== undefined || target !== undefined)) return no("refused: path, replace and stack are for show only");
        let layout = "";
        if (action === "show") {
          if (path === undefined) return no("refused: show needs a path");
          if (!pathShapeOk(path)) return no(`refused: ${path} is not a resource path`);
          const stack = buildStack(config, target ?? defaultAddon(config) ?? "vanilla");
          const id = stack.layers.at(-1)?.id;
          let resolved: string;
          try {
            resolved = pathIn(stack.layers, path, []);
          } catch {
            return no(`refused: ${path} is not a registered resource in stack ${id}`);
          }
          const first = providers(stack.layers, resolved)[0];
          if (!first) return no(`refused: ${path} is not a registered resource in stack ${id}`);
          if (!resolved.toLowerCase().endsWith(".layout")) return no(`refused: ${path} is not a .layout`);
          if (!first.guid) return no(`refused: ${path} has no GUID (no .meta), so it is not registered`);
          const given = /^\{([0-9A-Fa-f]{16})\}/.exec(path)?.[1];
          if (given && given.toUpperCase() !== first.guid.toUpperCase()) return no(`refused: {${given}} is not the GUID of ${resolved} in stack ${id} ({${first.guid}})`);
          layout = `{${first.guid}}${resolved}`;
          if (!pathShapeOk(layout.slice(18))) return no(`refused: ${path} is not a resource path`);
        }

        const local = LOCAL_HOSTS.includes(config.workbenchHost.toLowerCase());
        const owner = local ? await d.ownership(client.port) : { state: "foreign" as const, pid: undefined, proc: undefined };
        if (owner.state === "none") {
          const d = await client.blockingDialog(true);
          return no(`refused: the Workbench on port ${client.port} ${d ? `does not listen yet: ${d.text}` : "is not running"}`);
        }
        if (owner.state !== "owned" || owner.pid === undefined) return no(`refused: the Workbench on port ${client.port} was not started by this MCP`);
        const pid = owner.pid;
        const created = createdOf(owner.proc, pid);
        if (created === undefined) return no(`refused: the Workbench on port ${client.port} cannot be identified (its start time was not read)`);

        const peer: BoundPeer = { pid, created, owned: true, deps: client.ownerProbe, refuse: () => undefined };
        let swapped = "";
        const quiet: WorkbenchClient = Object.create(client, { config: { value: { ...config, autoWatch: false } } });
        const bound = <T = Record<string, unknown>>(name: string, params: Record<string, unknown> = {}, options?: WorkbenchCallOptions) =>
          quiet.callBound<T>(name, params, peer, { ...options, noWatch: true }).then((r) => {
            if ("refused" in r) {
              swapped = r.refused;
              throw new WorkbenchError(r.refused);
            }
            return r.result;
          });
        const gone = (after: string) => refuse(`refused: the Workbench on this port is no longer the owned one (${swapped.replace(control, " ")}); ${after}`);

        let start = "";
        let log: Awaited<ReturnType<typeof markedLog>> | undefined;
        let unchecked = "";
        if (action === "show") {
          try {
            if (!client.reloadProbe.logsRoot()) unchecked = "no logs folder is configured";
            else {
              const seen = Object.create(quiet, { rawCall: { value: (name: string, params?: Record<string, unknown>, options?: WorkbenchCallOptions) => ((start ||= name), bound(name, params, options)) } });
              log = await markedLog(seen, await reloadOwner(client));
              if ("unchecked" in log) unchecked = log.unchecked;
            }
          } catch (e) {
            unchecked = message(e);
          }
          if (swapped) return gone("nothing was sent");
          if (log && "dialog" in log && log.dialog) return refuse(`refused: ${unchecked}\n${nothing}`);
        }
        try {
          let reply: Handled;
          try {
            reply = await bound<Handled>(HANDLER, action === "show" ? { action, path: layout, replace: replace ?? true } : { action });
          } catch (e) {
            if (swapped) return gone(action === "show" ? "nothing was sent" : "nothing was removed");
            if (e instanceof WorkbenchError && e.code === "TIMEOUT") {
              return refuse(`refused: ${e.message}; ${action === "show" ? "the layout may still have been shown; call clear after the dialog is answered" : "the layout may still be shown; call clear again after the dialog is answered"}`);
            }
            if (e instanceof WorkbenchError && e.message.includes("the MCP handlers are not loaded")) return refuse(e.message);
            return refuse(`${message(e)}\n${nothing}`);
          }
          let blocked = "";
          const closed = async () => {
            if (!log || !("log" in log)) return "";
            const end = `EMCP_Mark_${randomBytes(8).toString("hex")}`;
            await bound(end).catch((e) => {
              if (namesDialog(e)) blocked = e.message;
            });
            if (swapped) {
              unchecked = "the end marker was not sent: the owned Workbench changed";
              return "";
            }
            if (blocked) unchecked = blocked;
            return blocked ? "" : end;
          };
          const afterwards = () => gone("the layout may still have been shown; call clear once the owned Workbench answers on this port");
          const sectionOf = (end: string) => (end && log && "log" in log ? errorsSection(client, log.log.path, start, end) : `Script errors: not checked (${unchecked})`);
          const widgetCreated = flag(reply?.created);
          if (widgetCreated === undefined) {
            const note = action === "show" ? "nothing more was done; the layout may still have been shown" : "the outcome is unknown; layouts may already have been removed; call clear again";
            return refuse(`refused: ${HANDLER} gave a malformed reply (created); ${note}`);
          }
          const tracked = `tracked: ${reply.tracked ?? 0}`;
          const why = String(reply.message ?? "").replace(control, " ");
          const refused = (reason: string) => refuse(`${reason}. ${nothing}\n${tracked}`);
          if (action === "clear") {
            if (reply.status === "ok") return { content: [text(`cleared: ${reply.removed ?? 0}\n${tracked}`)] };
            if (reply.status === "not_ready") return refuse(`refused: not ready: ${why}; nothing was removed\n${tracked}`);
            return refused(`refused: ${why || `${HANDLER} gave no reason`}`);
          }
          if (reply.status === "not_ready") return refused(`refused: not ready: ${why}`);
          if ((reply.status === "refused" && why === NOT_CREATED) || (reply.status === "ok" && !widgetCreated)) {
            const end = await closed();
            return refuse(`refused: Workbench could not create ${layout} (${NOT_CREATED}); check that the project this Workbench loaded holds it. ${nothing}\n${tracked}\n${await sectionOf(end)}`);
          }
          if (reply.status !== "ok") return refused(`refused: ${why || `${HANDLER} gave no reason`}`);

          const end = await closed();
          if (swapped) return afterwards();
          if (blocked) return refuse(`refused: ${blocked}\nno picture was taken; the layout is still shown and tracked; clear removes it\n${tracked}`);
          const shot = await picture(pid, created, maxDimension).catch((e: unknown) => message(e));
          const section = await sectionOf(end);
          if (typeof shot === "string") {
            const head = shot === CHANGED ? [shot] : [shot.startsWith("refused") ? shot : `refused: ${shot}`, "the layout is still shown and tracked; clear removes it"];
            return refuse([...head, tracked, section].join("\n"));
          }
          const lines = [
            `shown: ${layout}`,
            tracked,
            `removed: ${reply.removed ?? 0}`,
            "route: window capture (PrintWindow of the whole Workbench window)",
            `saved: ${shot.file}`,
            `captured size: ${shot.full.width}x${shot.full.height}`,
            `returned size: ${shot.image.width}x${shot.image.height}`,
            ...(shot.side < shot.wanted ? [`made smaller than ${shot.wanted} to keep the reply under the size cap`] : []),
            shot.blank ? `blank: yes (${shot.blank})` : "blank: no",
            section,
          ];
          return { content: [{ type: "image" as const, data: shot.bytes.toString("base64"), mimeType: "image/png" }, text(lines.join("\n"))] };
        } finally {
          if (log && "log" in log) await log.log.close();
        }
      } catch (e) {
        return no(`refused: ${message(e)}`);
      }
    }
  );
}
