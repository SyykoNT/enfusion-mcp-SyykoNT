import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { linkOnPath } from "../utils/instances.js";
import { LogCursor, resolveLogFile } from "../utils/logwatch.js";
import { myGamesDir } from "../utils/game-paths.js";
import { launchProcessSnapshot, sleep, validCreation, type ProcInfo } from "../utils/process.js";
import { endExactProcess } from "../utils/lane-process.js";
import { BASE_GAME } from "../workbench/launch-cause.js";
import { folderTime, pinLogFile, type LogPin } from "../workbench/own-log.js";
import { dialogKind, dialogText, isDialog, leakAssertButton } from "./signals.js";
import { isHeadlessMainWindow, isProgressWindow } from "./probe.js";
import { helper, type HelperWin } from "./win-helper.js";

const POLL_MS = 1000;
const SHELL_INJECTED = /^UAC[ _]?Input ?Indicator/;
const ADDON_ERROR = /(?:\b(?:Game )?Addon '[0-9A-F]{16}' not found|\bdependency '[0-9A-F]{16}' can't be added)/i;

const CANT_COMPILE = /Can't compile ".+" script module/;
const SCRIPT_ERROR_WINDOW = /^Launch window "Arma Reforger Workbench" \(Qt\d+QWindowToolSaveBits\)/;

export const isScriptErrorWindow = (dialog: string | undefined, log: string) => !!dialog && SCRIPT_ERROR_WINDOW.test(dialog) && dialog.includes("ended and confirmed gone") && CANT_COMPILE.test(log);
export const isAddonError = (line: string) => ADDON_ERROR.test(line);

export const profileLaunchLog = (dir: string, started: number) => () => {
  const pin = (file: string | null) => {
    if (!file) return null;
    const log = pinLogFile(file, () => !linkOnPath(file));
    return log && (log.bornMs ?? 0) >= started ? log : null;
  };
  return pin(resolveLogFile({ dir, newerThan: started })) ??
    pin(resolveLogFile({ dir: join(dir, "logs"), newerThan: started }));
};

const asLogged = (line: string) => line.replace(/( -\w+)=/g, "$1 ").trimEnd();

function logHeaders(file: string): string[] {
  const bytes = Buffer.alloc(64 * 1024);
  const fd = openSync(file, "r");
  try {
    return bytes.toString("utf-8", 0, readSync(fd, bytes, 0, bytes.length, 0)).split(/\r?\n/).filter((line) => line.includes("CLI Params:")).map(asLogged);
  } finally {
    closeSync(fd);
  }
}

export const sharedLaunchLog = (root: string, created: number, args: string[]) => {
  const params = asLogged(`CLI Params: ${args.join(" ").replace(/"/g, "")}`);
  const folders = () => [root, join(myGamesDir(), "ArmaReforgerWorkbench", "logs")].flatMap((dir) => { try { return readdirSync(dir).map((name) => join(dir, name)); } catch { return []; } });
  return () => folders()
    .filter((folder) => folderTime(folder) >= created - 1000 && folderTime(folder) <= created + 60_000)
    .map((folder) => join(folder, "console.log"))
    .find((file) => {
      try {
        const headers = logHeaders(file);
        return headers.length === 1 && headers[0].endsWith(params);
      } catch {
        return false;
      }
    });
};

export function missingAddonStep(text: string): string | undefined {
  const guid = (/Can't find '([0-9A-F]{16})'/i.exec(text) ?? ADDON_ERROR.exec(text)?.[0].match(/'([0-9A-F]{16})'/i))?.[1].toUpperCase();
  if (!guid) return undefined;
  return guid === BASE_GAME
    ? `${guid} is the base game's own addon: start the program from the game folder, or add the game's addons folder to addonsDirs, then start again.`
    : `Addon ${guid} is missing: add the folder that holds it to addonsDirs, or download the mod, then start again.`;
}

export const isLaunchPopup = (w: HelperWin, workbench = false): boolean =>
  w.cls === "#32770" || (!(workbench && w.owner === 0 && !isDialog(w) && /^\w+(?: \w+)? Editor - .*\.\w+\*?$/.test(w.text)) && /error|assert|missing addon|crash|exception|fatal/i.test(w.text));
export const isOpenWindow = (w: HelperWin) => !!w.visible && !w.unread && !SHELL_INJECTED.test(w.cls);
export const windowParts = (w: HelperWin) => ({
  body: dialogText({ ...w, children: w.children?.filter((c) => c.cls.toLowerCase() === "static") }),
  buttons: w.children?.filter((c) => c.cls === "Button" && c.text).map((c) => c.text) ?? [],
});

export const launched = new Map<number, number>();

type Identity = { pid: number; created: number; exe?: string };
type Options = {
  headless?: boolean;
  workbench?: boolean;
  desktop?: string;
  log?: () => string | LogPin | null | undefined;
  online?: RegExp;
  ready?: () => boolean;
};

const defaults = { snapshot: launchProcessSnapshot, windows: helper.launchWindows, end: endExactProcess };

export class LaunchWatchdogError extends Error {
  constructor(message: string, readonly detectedAt: number, readonly leakAssert = false) { super(message); }
}

export function watchLaunch(root: { pid: number; created?: number; exe?: string }, o: Options, deps = defaults) {
  const owned = new Map<number, Identity>();
  const replaced = new Set<number>();
  const absentBy = new Map<number, number>();
  const abort = new AbortController();
  let active = Number.isSafeInteger(root.pid) && root.pid > 0 && root.pid <= 0xffff_ffff && validCreation(root.created);
  if (active) {
    owned.set(root.pid, { ...root, created: root.created! });
    launched.set(root.pid, root.created!);
  }
  let warning: string | undefined;
  let scriptsFailedAt: number | undefined;
  let cursor: LogCursor | undefined;
  let failure: Promise<never> | undefined;
  let reject!: (e: Error) => void;
  const failed = new Promise<never>((_, no) => { reject = no; });
  void failed.catch(() => {});
  let pending: Promise<ProcInfo[]> | undefined;
  let probePending = false;
  let mainWindow: string | undefined;

  function record(rows: ProcInfo[]) {
    const current = new Map(rows.map(r => [r.pid, r]));
    for (const r of rows) {
      const old = owned.get(r.pid);
      if (old && validCreation(r.created) && old.created !== r.created) replaced.add(r.pid);
    }
    for (let size = -1; size !== owned.size;) {
      size = owned.size;
      for (const r of rows) {
        const parent = owned.get(r.ppid);
        if (!owned.has(r.pid) && parent && !replaced.has(r.ppid) &&
            validCreation(r.created) && r.created >= parent.created && r.created <= (absentBy.get(r.ppid) ?? Infinity)) owned.set(r.pid, r);
      }
    }
    const now = Date.now();
    const unread = rows.some(r => !validCreation(r.created) && (owned.has(r.pid) || (owned.has(r.ppid) && !replaced.has(r.ppid))));
    const live = [...owned.values()].flatMap(r => {
      const row = current.get(r.pid);
      if (!row && !absentBy.has(r.pid)) absentBy.set(r.pid, now);
      return row?.created === r.created ? [{ ...r, exe: row.exe ?? r.exe }] : [];
    });
    return { live, unread };
  }

  async function endTree() {
    let empty = false;
    for (let round = 0; round < 4; round++) {
      try {
        const { live, unread } = record(await (pending ?? deps.snapshot()));
        if (!live.length && !unread && empty) return true;
        empty = !live.length && !unread;
        if (live.length) await Promise.all(live.map(r => r.exe && deps.end({ ...r, exe: r.exe }, 2500)));
      } catch {
        empty = false;
      }
      await sleep(200);
    }
    try {
      const { unread, live } = record(await deps.snapshot());
      return empty && !unread && !live.length;
    } catch { return false; }
  }

  function stop() {
    active = false;
    clearInterval(timer);
  }

  function fail(why: string, leakAssert = false) {
    if (failure) return failure;
    stop();
    abort.abort();
    const detectedAt = Date.now();
    failure = (async () => {
      const gone = await endTree();
      const step = missingAddonStep(why);
      throw new LaunchWatchdogError(`${why}\n${step ? `${step}\n` : ""}${gone
        ? `Launch process tree (PID ${root.pid}) ended and confirmed gone. Release the grant for this ended launch, if booked.`
        : `Launch cleanup could not confirm the process tree (PID ${root.pid}) is gone. Keep its grant until exit is confirmed.`}`, detectedAt, leakAssert && gone);
    })();
    void failure.catch(reject);
    return failure;
  }

  function unread(why: string) {
    const message = `dialog watchdog could not read windows: ${why}`;
    if (o.headless) void fail(message);
    else warning ??= message;
  }

  function checkLog() {
    try {
      const selected = o.log?.();
      if (!selected) return;
      const file = typeof selected === "string" ? selected : selected.file;
      if (cursor?.file !== file) cursor = new LogCursor(file, "start", typeof selected === "string" ? undefined : selected);
      for (const line of cursor.read()) {
        if (ADDON_ERROR.test(line)) { void fail(line); return; }
        if (CANT_COMPILE.test(line)) scriptsFailedAt ??= Date.now();
        if (o.online?.test(line)) { stop(); return; }
      }
    } catch {
      cursor = undefined;
    }
  }

  async function poll() {
    if (!active) return;
    checkLog();
    if (!active) return;
    try { if (o.ready?.()) stop(); } catch {}
    if (!active || pending) return;
    let live: Identity[];
    try {
      pending = deps.snapshot();
      const sample = record(await pending);
      live = sample.live;
      if (sample.unread && active) unread("a launch process creation time could not be read");
    } catch (e) {
      if (active) unread((e as Error).message);
      return;
    } finally {
      pending = undefined;
    }
    if (!active || !live.length || probePending) return;
    probePending = true;
    try {
      const result = await deps.windows(live, !!o.headless, o.desktop);
      if (!active) return;
      if ("unavailable" in result) {
        const current = await deps.snapshot();
        if (!active) return;
        const sample = record(current);
        if (sample.unread || sample.live.length) unread(result.unavailable);
        return;
      }
      let leak: string | undefined;
      for (const row of result.rows) {
        if ("unavailable" in row) {
          if (!row.unavailable.includes("it exited, was replaced or could not be read")) { unread(row.unavailable); if (!active) return; }
          else {
            const current = await deps.snapshot();
            if (!active) return;
            const sample = record(current);
            if (sample.unread || sample.live.some(r => r.pid === row.pid)) { unread(row.unavailable); if (!active) return; }
          }
          continue;
        }
        const own = (w: typeof row.wins[number]) => !!o.headless && row.pid === root.pid && w.visible && isHeadlessMainWindow(w);
        if (row.pid === root.pid) {
          const main = row.wins.find(own);
          mainWindow = main && `Launch window "${main.text}" (${main.cls}), taken for the run's own main window`;
        }
        const cands = row.wins.filter(w => isOpenWindow(w) && !own(w) && !(o.headless && ((w.text.startsWith("Validating ") && !w.children?.some(c => c.cls === "Button")) || isProgressWindow(w, row.wins))) && (o.headless ||
          ((!o.workbench || dialogKind(w) === "other") && isLaunchPopup(w, o.workbench))));
        const isLeak = (w: typeof cands[number]) => !!o.headless && leakAssertButton(w) !== undefined;
        const win = cands.find(w => !isLeak(w));
        const describe = (w: typeof cands[number]) => {
          const { body, buttons } = windowParts(w);
          return `Launch window "${w.text}" (${w.cls})${body ? `: ${body}` : ""}${buttons.length ? ` buttons: ${buttons.join(", ")}` : ""}`;
        };
        if (win) {
          void fail(describe(win));
          return;
        }
        if (cands.length) leak ??= describe(cands[0]);
        if (row.wins.some(w => w.unread || w.cut)) { unread("a launch window could not be read in full"); if (!active) return; }
      }
      if (leak) void fail(leak, true);
    } catch (e) {
      if (active) unread((e as Error).message);
    } finally {
      probePending = false;
    }
  }

  const timer = active ? setInterval(() => void poll(), POLL_MS) : undefined;
  void poll();
  return {
    failed,
    signal: abort.signal,
    race: <T>(wait: Promise<T>) => Promise.race([wait, failed]),
    warning: () => warning,
    scriptsFailedAt: () => scriptsFailedAt,
    logFile: () => cursor?.file,
    openWindow: () => mainWindow,
    check: () => failure,
    stop,
    async finish() {
      if (active) checkLog();
      stop();
      if (failure) await failure;
    },
    async desktopError() {
      if (failure) await failure;
      stop();
      return validCreation(root.created) && await endTree();
    },
  };
}
