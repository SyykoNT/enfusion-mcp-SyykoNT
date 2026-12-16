import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import { pidInstanceFile, readInstance, WORKBENCH_INSTANCES } from "../utils/instances.js";
import { laneActingRefusal } from "../utils/lane-acting.js";
import { runningImages } from "../utils/process.js";
import { workbenchImages } from "../utils/workbench-image.js";
import { isLaunchPopup, isOpenWindow, launched, missingAddonStep, windowParts } from "./launch.js";
import { dialogKind } from "./signals.js";
import { watcherAnswers } from "./wb-watch.js";
import { createHelper, KNOWN_IMAGES } from "./win-helper.js";

const LIST_MS = 500;
const WINDOWS_MS = 1000;
const FRESH_MS = 2000;
const POLL_MS = 3000;
const WATCHER_TICK_MS = 5500;
const ANSWER_MS = 20_000;
const SHOWN = 5;

export interface Popup {
  pid: number;
  image: string;
  created?: number;
  own: boolean;
  workbench: boolean;
  title: string;
  body: string;
  buttons: string[];
  openMs: number;
}

export const PROCESS_TOOLS: ReadonlySet<string> = new Set([
  "capture_screenshot", "capture_sequence", "capture_viewport", "capture_windows", "env_check", "game", "game_duplicate", "log_read", "log_watch",
  "mission_preflight", "mission_server", "mod", "runtime_call", "runtime_inspect", "scenario_create", "scenario_create_conflict", "script_check", "script_errors", "server",
  "wb_cleanup", "wb_clipboard", "wb_close", "wb_component", "wb_connect", "wb_control_action", "wb_controls", "wb_diag_menu", "wb_diagnose", "wb_dialog_action",
  "wb_dialogs", "wb_entity_create", "wb_entity_delete", "wb_entity_duplicate", "wb_entity_inspect", "wb_entity_list", "wb_entity_modify", "wb_entity_select",
  "wb_execute_action", "wb_handlers", "wb_launch", "wb_layers", "wb_layout_preview", "wb_localization", "wb_native_probe", "wb_open_resource", "wb_play",
  "wb_play_test", "wb_prefabs", "wb_projects", "wb_read_props", "wb_reload", "wb_resources", "wb_save", "wb_script_editor", "wb_state", "wb_stop",
  "wb_terrain", "wb_texture_import", "wb_undo_redo", "wb_validate", "wb_watch",
]);

type Popups = Pick<Config, "lane" | "workbenchLaneExes" | "autoWatch" | "scriptAuth" | "profile">;
const defaults = { processes: runningImages, windows: createHelper().launchWindows };
const firstSeen = new Map<string, number>();

function start(config: Popups, deps = defaults) {
  const workbenches = workbenchImages(config).map((name) => name.toLowerCase());
  const processes = config.profile !== undefined && !launched.size ? Promise.resolve([]) : deps.processes([...KNOWN_IMAGES, ...workbenchImages(config)]);
  const popups = processes.then(async (rows) => {
    for (const key of firstSeen.keys()) if (!rows.some((row) => key.startsWith(`${row.pid}:`))) firstSeen.delete(key);
    const records = new Map(rows.filter((row) => workbenches.includes(row.image.toLowerCase())).map((row) => [row.pid, readInstance(pidInstanceFile(WORKBENCH_INSTANCES, row.pid))]));
    const desktops = new Map<string | undefined, typeof rows>();
    for (const row of rows) {
      const desktop = records.get(row.pid)?.desktop;
      const key = desktop && /^Emcp-[0-9a-f]{32}$/.test(desktop) ? desktop : undefined;
      desktops.set(key, [...(desktops.get(key) ?? []), row]);
    }
    const found: Popup[] = [];
    for (const [desktop, group] of desktops) {
      const read = await deps.windows(group.map(({ pid }) => ({ pid })), false, desktop);
      if ("unavailable" in read) continue;
      for (const row of read.rows) {
        const image = group.find((p) => p.pid === row.pid)?.image;
        if (!image || "unavailable" in row) continue;
        const workbench = records.has(row.pid);
        const record = records.get(row.pid);
        const own = row.created !== undefined && launched.get(row.pid) === row.created;
        if (config.profile !== undefined && (!own || record?.profile !== config.profile || record.created !== row.created)) continue;
        const prefix = `${row.pid}:${row.created}:`;
        for (const key of firstSeen.keys()) if (key.startsWith(prefix) && !row.wins.some((w) => key === prefix + w.hwnd)) firstSeen.delete(key);
        for (const w of row.wins.filter(isOpenWindow)) {
          const kind = workbench ? dialogKind(w) : "other";
          if (!isLaunchPopup(w, workbench) && kind !== "script_authorization") continue;
          const key = prefix + w.hwnd;
          const since = firstSeen.get(key) ?? Date.now();
          firstSeen.set(key, since);
          const openMs = Date.now() - since;
          if (config.autoWatch === true && config.profile === undefined && !laneActingRefusal(config) && (kind === "leak_assert" || (kind === "script_authorization" && config.scriptAuth !== "off")) && openMs < WATCHER_TICK_MS) continue;
          if (workbench && row.created !== undefined && openMs < ANSWER_MS && watcherAnswers({ pid: row.pid, created: row.created }, [w])) continue;
          found.push({ pid: row.pid, image, created: row.created, own, workbench, title: w.text, ...windowParts(w), openMs });
        }
      }
    }
    return found;
  });
  processes.catch(() => {});
  popups.catch(() => {});
  return { processes, popups };
}

export const openPopups = (config: Popups, deps = defaults): Promise<Popup[]> => start(config, deps).popups;

const clean = (s: string, max: number) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);

export function popupNotice(popups: Popup[]): string {
  const lines = popups.slice(0, SHOWN).flatMap((p) => {
    const server = /Server/i.test(p.image);
    const stop = p.workbench ? "`wb_close`" : `\`${server ? "server" : "game"} stop\` or \`mission_server stop\`, whichever started it`;
    const step = missingAddonStep(p.body);
    const seconds = Math.round(p.openMs / 1000);
    return [
      `**Open popup in ${p.image} (PID ${p.pid}), ${p.own ? "started" : "not started"} by this MCP.** That process waits until someone answers it.`,
      `"${clean(p.title, 200)}"${p.body ? `: ${clean(p.body, 300)}` : p.workbench && p.own ? " (`wb_dialogs` reads its text)" : ""}${p.buttons.length ? ` Buttons: ${clean(p.buttons.join(", "), 200)}.` : ""} ${seconds ? `Open for at least ${seconds} s.` : "First seen now."}`,
      `Next: ${p.own ? `end it with ${stop}` : "ask whoever started that process to answer the popup or end the process; this MCP does not"}. ${step ?? "Fix what the popup names before starting it again."}`,
    ];
  });
  if (popups.length > SHOWN) lines.push(`${popups.length - SHOWN} more open popup(s) are not listed.`);
  return lines.join("\n");
}

const within = <T>(wait: Promise<T>, ms: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([wait, new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), ms); })]).catch(() => undefined).finally(() => clearTimeout(timer));
};

async function settled(check: ReturnType<typeof start>, end: number): Promise<Popup[] | undefined> {
  const rows = await within(check.processes, end - WINDOWS_MS - Date.now());
  return rows?.length ? within(check.popups, end - Date.now()) : rows && [];
}

export function popupNotices(server: McpServer, config: Popups, deps = defaults): void {
  const inner = server.server;
  let shared: ReturnType<typeof start> | undefined;
  const set = inner.setRequestHandler.bind(inner) as (schema: unknown, handler: (...a: any[]) => unknown) => void;
  inner.setRequestHandler = ((schema: unknown, handler: (...a: any[]) => unknown) =>
    set(schema, schema !== CallToolRequestSchema ? handler : async (request: { params: { name: string } }, extra: unknown) => {
      if (!PROCESS_TOOLS.has(request.params.name)) return handler(request, extra);
      const began = Date.now();
      if (!shared) {
        const check = shared = start(config, deps);
        void check.popups.catch(() => {}).finally(() => { if (shared === check) shared = undefined; });
      }
      const first = shared;
      const result = (await handler(request, extra)) as { content?: unknown[] };
      const end = Date.now() + LIST_MS + WINDOWS_MS;
      let popups = Date.now() - began < FRESH_MS ? await settled(first, end) : undefined;
      if (popups?.length || Date.now() - began >= FRESH_MS) popups = await settled(start(config, deps), end) ?? popups;
      return popups?.length ? { ...result, content: [{ type: "text", text: popupNotice(popups) }, ...(result.content ?? [])] } : result;
    })) as typeof inner.setRequestHandler;
}

export function untilPopup(config: Popups, follows: (p: Popup) => boolean | Promise<boolean>, deps = defaults) {
  const abort = new AbortController();
  let popup: Popup | undefined;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const p of await openPopups(config, deps)) if (await follows(p)) {
        popup ??= p;
        clearInterval(timer);
        abort.abort();
        return;
      }
    } catch {
    } finally {
      busy = false;
    }
  }, POLL_MS);
  timer.unref();
  return { signal: abort.signal, popup: () => popup, stop: () => clearInterval(timer) };
}
