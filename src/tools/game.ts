import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { TAIL_SCAN_BYTES, tailLines } from "../utils/log-tail.js";
import { join, resolve } from "node:path";
import { myGamesDir } from "../utils/game-paths.js";
import type { Config } from "../config.js";
import { readInfo } from "../pak/stack.js";
import { readGproj, resolveGproj } from "../workbench/cli.js";
import { findPids, newestDir, sleep, clientProcesses, refusedArg, DISABLE_CRASH_REPORTER, NO_THROW } from "../utils/process.js";
import { profileLaunchLog, watchLaunch } from "../watchdog/launch.js";
import { runErrors, waitFor } from "../utils/logwatch.js";
import { INSTANCE_FILE, OWNER, pidInstanceFile, scan, planStop, leftAloneLine, notEndedLine, instanceTable, notTouched, startedNote, linkOnPath, endEntry, type Ended, type Instance } from "../utils/instances.js";
import { homeHeld, homeMkdir } from "../utils/held-files.js";
import { actionArg } from "../utils/action-arg.js";
import { isMissionHeader, laneStartBusy, launchReceipt } from "./mission-server.js";
import { beAfter, beBefore, beOff } from "../utils/battleye.js";
import { isLiftedLane } from "../utils/lane-acting.js";
import { launchAddonRefusal } from "../utils/launch-addons.js";
import { exactEntry, gameCollision, gameReadRefusal, gameRows, leftIdentity, ownGameEntries, publishGameStart, spawnResult, START_BUSY, stopGameEntry, takeGameStart, unseenGameRecords, wasEnded, type StartHolder } from "../utils/generic-proc.js";

const GAME_EXE = "ArmaReforgerSteam.exe";
const LOAD_SEC = 45;
const ADDONS_LOADED = /ENGINE\s+: Loaded addons:/;
const GAME_DIAG_EXE = "ArmaReforgerSteamDiag.exe";
const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

export function clientLogDir(root: string, startedAt: number): string | undefined {
  if (!existsSync(root)) return undefined;
  const name = readdirSync(root).find((n) => {
    const m = /^logs_(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)$/.exec(n);
    const t = m && new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() - startedAt;
    return t !== null && t >= -1000 && t <= 10_000;
  });
  return name && join(root, name);
}

export const KEEP_PROFILES = 5;
const PROFILE_NAME = /^\d{8}-\d{6}$/;

export function profileStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function profileDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && PROFILE_NAME.test(e.name)).map((e) => join(root, e.name)).sort();
}

export function pruneProfiles(root: string, keep = KEEP_PROFILES, rm = (p: string) => rmSync(p, { recursive: true, force: true }), reserved?: string): string[] {
  const all = profileDirs(root).filter((p) => !reserved || resolve(p) !== resolve(reserved));
  const old = all.slice(0, Math.max(0, all.length - keep));
  if (old.length && linkOnPath(root)) return old;
  const kept: string[] = [];
  for (const p of old) {
    try {
      rm(p);
    } catch {
      kept.push(p);
    }
  }
  return kept;
}

export function clientLogSessions(config: Config, since = 0): string[] {
  const roots = [...profileDirs(resolve(config.clientProfilesRoot, "game")).map((p) => join(p, "logs")), join(myGamesDir(), "ArmaReforger", "logs")];
  return roots
    .flatMap((r) => (existsSync(r) ? readdirSync(r, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith("logs_")).map((e) => join(r, e.name)) : []))
    .map((p) => ({ p, t: statSync(p).mtimeMs }))
    .filter((x) => x.t >= since)
    .sort((x, y) => y.t - x.t)
    .map((x) => x.p);
}

export const newestClientLog = (config: Config, since = 0): string | null => clientLogSessions(config, since)[0] ?? null;

export function registerGame(server: McpServer, config: Config): void {
  server.registerTool(
    "game",
    {
      description:
        "Default action: status. Start / stop the Arma Reforger game client for testing: load local packed addons (built with `mod` build), " +
        "join a server directly (connect=IP[:port], e.g. the local `server start`), or open a world straight away. " +
        "A {GUID}Missions/Name.conf mission header is accepted as `world` and passed as `-server {GUID}path`, as `mission_server` does for a dedicated server; " +
        "what a game client does with it is unconfirmed: Bohemia documents `-server <world>` for the game executable only with a .ent world, and nothing about a header. " +
        "A launch passes -profile set to a new MCP-owned folder under the MCP's client profiles folder (five earlier ones are kept). It is refused, with nothing started, when a junction or symbolic link is found at the game folder under it or at any folder above that (checked before anything is made, and the game folder again before the new folder is made and old ones are removed; a link put there after those checks is not seen); userProfile=true uses the user's own profile instead, and the client profiles folder and every folder above it are then checked for links the same way before the spawn. " +
        "The new folder is made before any old one is removed, and a folder already at that name refuses the launch with nothing removed. The launch record write refuses when there is a link at the record path or at a folder above it, or a folder at the record path: the reply 'Game not recorded' names the path, and the client just started is not ended by this call (the reply gives its PID; a process confirmed as the one this call started has no record and is said to need ending by hand, and for an unconfirmed PID the reply says to check that the process at that PID is the one you started before ending it by hand). When the BattlEye check fails after the launch (a module found, or the module list unreadable), the client is not ended by this call either: the reply gives its PID, keeps its record, and says to end it with `game stop` when the process is confirmed, or that it could not be confirmed as the one this call started. " +
        "'logs' tails the client console log (script errors at runtime). " +
        "stop is refused under an HTTP profile. " +
        "`game stop`, `server stop` and `mission_server stop` never end a process started by an earlier MCP session; they name each one with its PID, to be ended by hand. " +
        "The client runs with -noThrow (Bohemia documents it as disabling error dialogs), and the status reply reports the script exceptions (VM exceptions) and crash.log of each client this MCP started, when it has any. " +
        "Launch replies report the recorded PID and OS creation time when available. There is no background process watcher; use status or logs for diagnostics and stop for a manual stop.",
      inputSchema: {
        action: actionArg(["launch", "stop", "status", "logs"], "status"),
        addons: z.array(z.string()).optional().describe("(launch) Local addon folder names to load from their packed build"),
        connect: z.string().optional().describe("(launch) Join this server, e.g. '127.0.0.1' or '127.0.0.1:2001' (uses the Diag exe)"),
        world: z.string().optional().describe("(launch) World to load on start, e.g. 'worlds/MP/MPTest.ent', or a mission header '{GUID}Missions/Name.conf' (uses the Diag exe; a header needs its {GUID})"),
        windowed: z.boolean().optional().describe("(launch) Windowed mode"),
        extraArgs: z.array(z.string()).optional().describe("(launch) Extra CLI args"),
        userProfile: z.boolean().optional().describe("(launch) Use your own game profile (saves and settings are written there) instead of a temporary MCP profile"),
        force: z.boolean().optional().describe("(stop) Kill instead of asking to close. Still only clients this MCP started"),
        adoptOrphans: z.boolean().optional().describe("(stop) A stop always names each client left by an ended MCP session on this lane (same NET API port) with its PID and never ends it. adoptOrphans adds only the Left alone lines for such clients of another lane or with no lane in the record"),
        lines: z.number().int().min(1).max(2000).default(80),
        errorsOnly: z.boolean().optional().describe("(logs) Only (E)/(W)/(F) lines"),
      },
    },
    async (a) => {
      const lane = isLiftedLane(config);
      if (a.action === "stop" && config.profile !== undefined) return text("**Not stopped.** game stop does not run in profile mode (HTTP profiles); end it by hand.", true);
      const refused = lane && (a.action === "launch" || a.action === "stop") && gameReadRefusal(config);
      if (refused) return text(refused, true);
      const logsDir = join(myGamesDir(), "ArmaReforger", "logs");
      const gameProfiles = resolve(config.clientProfilesRoot, "game");
      const running = () => [...findPids(GAME_EXE), ...findPids(GAME_DIAG_EXE)];
      let lock: StartHolder | undefined;
      let watch: ReturnType<typeof watchLaunch> | undefined;
      try {
        if (a.action === "launch") {
          const port = a.connect?.match(/^[A-Za-z0-9][\w.-]*(?::(\d{1,5}))?$/);
          if (a.connect && (!port || (port[1] !== undefined && (Number(port[1]) < 1 || Number(port[1]) > 65535)))) {
            return text(`connect must be host or host:port (port 1-65535), e.g. 127.0.0.1:2001: ${a.connect}`, true);
          }
          const header = a.world && /\.conf$/i.test(a.world) ? a.world : undefined;
          if (header && !isMissionHeader(header)) {
            return text(`A mission header must be {GUID}path .conf, for example {0123456789ABCDEF}Missions/Name.conf: a path-only resource name crashes or is ignored. Got: ${a.world}`, true);
          }
          if (a.world && !header && (!/^(\{[0-9A-Fa-f]{16}\})?[A-Za-z0-9][\w./-]*\.ent$/i.test(a.world) || a.world.split("/").includes(".."))) {
            return text(`world must be a .ent resource path, e.g. worlds/MP/MPTest.ent, or a {GUID}path .conf mission header: ${a.world}`, true);
          }
          const badArg = refusedArg(a.extraArgs ?? []);
          if (badArg) return text(`extraArgs may not contain ${badArg}: write-path flags (-profile, -logsDir, -addonDownloadDir, -addonTempDir, -saveDir, -cfg) and quotes are refused. For your own game profile use userProfile=true.`, true);
          const start = await takeGameStart();
          if (start === "busy") return text(START_BUSY, true);
          lock = start;
          if (lane) {
            const { rows, unknown } = await gameRows(config, "client");
            const local = ownGameEntries(rows, config, "client", config.clientProfilesRoot).filter((e) =>
              exactEntry(e, config) && !e.incomplete);
            const busy = laneStartBusy(local, unknown);
            if (busy) return text(busy, true);
          } else if (running().length) return text("The game is already running: `game stop` first.", true);
          const diag = !!(a.connect || a.world);
          const exe = join(config.gamePath, diag ? GAME_DIAG_EXE : GAME_EXE);
          if (!existsSync(exe)) return text(`Not found: ${exe} (set ENFUSION_GAME_PATH)`, true);
          const args: string[] = ["-noSplash", NO_THROW, DISABLE_CRASH_REPORTER];
          const guids: string[] = [];
          for (const name of a.addons ?? []) {
            const gproj = resolveGproj(config, name);
            const id = gproj ? readGproj(gproj).id || name : name;
            const packed = join(config.packedPath, id);
            const g = existsSync(packed) ? readdirSync(packed).find((f) => f.endsWith(".gproj")) : undefined;
            if (!g || !existsSync(join(packed, "data.pak"))) return text(`Addon "${name}" is not packed in ${packed}. Run \`mod\` action build first.`, true);
            const built = readInfo(join(packed, g)).guid;
            if (!/^[0-9A-F]{16}$/.test(built)) return text(`Addon "${name}": the packed build in ${packed} has no readable GUID. Run \`mod\` action build to rebuild it. Nothing was started.`, true);
            const want = gproj ? readInfo(gproj).guid : "";
            if (want && built !== want) return text(`Addon "${name}": the packed build in ${packed} has GUID ${built}, the project ${gproj} has ${want}. Run \`mod\` action build to rebuild it. Nothing was started.`, true);
            guids.push(built);
          }
          const profile = a.userProfile ? undefined : join(gameProfiles, profileStamp(new Date()));
          const collision = await gameCollision(config, { paths: [profile ?? join(myGamesDir(), "ArmaReforger")] });
          if (collision) return text(`**Game not started**: ${collision}. Nothing was written or started.`, true);
          if (!lock.alive()) return text("Game start lock ended before the first write. Nothing was written or started.", true);
          const workshop = profile && (guids.length || a.connect) && config.workshopPath && existsSync(config.workshopPath) ? [config.workshopPath] : [];
          const addonsDirs = [...(guids.length ? [config.packedPath] : []), ...workshop];
          if (addonsDirs.length) args.push("-addonsDir", addonsDirs.join(","));
          if (guids.length) args.push("-addons", guids.join(","));
          if (a.connect) args.push("-client", a.connect);
          if (header) args.push("-server", header);
          else if (a.world) args.push("-world", a.world);
          if (a.windowed) args.push("-window");
          if (profile) args.push("-profile", profile);
          args.push(...(a.extraArgs ?? []));
          const beRunning = beBefore();
          if (beRunning) return text(`${beRunning}. Nothing was started.`, true);
          const linked = (d: string) => text(`${d} is a junction or symbolic link, so no ${profile ? "temporary profile is made" : "launch record is written"} through it. Nothing was started. Remove the link${profile ? ", or use userProfile=true" : ""}.`, true);
          const link = linkOnPath(profile ? gameProfiles : config.clientProfilesRoot);
          if (link) return linked(link);
          const missing = launchAddonRefusal(config.gamePath, args);
          if (missing) return text(`**Game not started**: ${missing}`, true);
          let notRemoved: string[] = [];
          if (profile) {
            await homeMkdir(gameProfiles);
            if (lstatSync(gameProfiles).isSymbolicLink()) return linked(gameProfiles);
            try {
              await homeHeld(gameProfiles, () => mkdirSync(profile));
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
              return text(`${profile} already exists, so no new temporary profile is made there. Nothing was started. Launch again.`, true);
            }
            if (!lane) notRemoved = await homeHeld(gameProfiles, () => pruneProfiles(gameProfiles, KEEP_PROFILES, undefined, profile));
          }
          const profileLine =
            (profile ? `Profile: ${profile} (temporary, MCP-owned)` : "Profile: your own game profile (saves and settings are written there)") +
            (notRemoved.length ? `\nOld profile folder(s) that could not be removed, left in place: ${notRemoved.join(", ")}` : "") +
            (lane ? "\nNo shared game profiles were pruned on this lane." : "");
          const started = Date.now();
          const { pid, created } = spawnResult(await lock.spawn({ exe, args, cwd: config.gamePath }));
          const launchLog = profileLaunchLog(profile ?? join(myGamesDir(), "ArmaReforger"), started);
          watch = watchLaunch({ pid, created, exe }, { log: launchLog });
          const instance = pidInstanceFile(config.clientProfilesRoot, pid);
          const record: Instance = {
            kind: "client", name: "default", pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, startedAt: started, created, exe, netApiPort: config.workbenchPort, ...(profile ? { profileDir: profile } : {}),
          };
          const unrecorded = await publishGameStart(lock, instance, record, created);
          lock.close();
          lock = undefined;
          const loading = unrecorded ? undefined : (await watch.race(Promise.all([waitFor({
            log: () => { try { return launchLog(); } catch { return null; } }, patterns: [{ name: "loaded", regex: ADDONS_LOADED }], failPatterns: [], from: "start", pid, signal: watch.signal, timeoutMs: LOAD_SEC * 1000,
          }), sleep(3000)])))[0].status;
          await watch.finish();
          const warning = watch.warning();
          const note = (loading === undefined || loading === "matched" ? ""
            : loading === "exited" ? "\nThe client ended before its log showed that its addons were loaded."
            : `\nAfter ${LOAD_SEC} s the client's log does not show that its addons were loaded. Check it with \`game status\`.`) + (warning ? `\n${warning}` : "");
          if (unrecorded) return text(`**Game not recorded** (pid ${pid}): ${unrecorded}${note}`, true);
          if (loading === "exited") return text(`**Game launch failed** (pid ${pid}).${note}`, true);
          const be = beAfter([pid]);
          if (!be.ok) {
            return text(`**Game launch failed** (pid ${pid}): ${be.why}. ${startedNote(record, created, true, "game stop")}${note}`, true);
          }
          return text(`**Game launched** (pid ${pid})\n${beOff(be.n, "the client was not running")}\n${profileLine}\n\n${diag ? GAME_DIAG_EXE : GAME_EXE} ${args.join(" ")}\n${launchReceipt(record)}${note}`);
        }

        if (a.action === "stop") {
          const laneRows = lane ? await gameRows(config, "client") : undefined;
          const entries = laneRows
            ? ownGameEntries([...laneRows.rows, ...laneRows.unknown], config, "client", config.clientProfilesRoot)
            : scan(clientProcesses(), { clientRoot: config.clientProfilesRoot, kind: "client" });
          const plan = planStop(entries, { adoptOrphans: a.adoptOrphans, roots: [config.clientProfilesRoot], netApiPort: config.workbenchPort });
          const { stop } = plan;
          const others = entries.filter((e) => !stop.includes(e) && !plan.orphans.includes(e));
          const untouched = notTouched(others, "game client");
          const left = leftAloneLine(plan);
          const notEnded = notEndedLine(plan.orphans, (e) => `pid ${e.proc.pid}`);
          if (lane) {
            const stopLock = await takeGameStart();
            if (stopLock === "busy") return text("Game start lock is busy. No client was stopped.", true);
            lock = stopLock;
            const skipped = others.filter((e) => e.inst?.netApiPort === config.workbenchPort && e.inst.ownerPid === OWNER.pid);
            const root = config.clientProfilesRoot;
            const records = existsSync(root) && !linkOnPath(root)
              ? readdirSync(root).filter((f) => /^\d+\./.test(f) && f.endsWith(`.${INSTANCE_FILE}`)).map((f) => join(root, f)) : [];
            const results = [
              ...skipped.map((e) => `PID ${e.proc.pid}: ${leftIdentity(e.proc.pid, e.inst?.created)}`),
              ...unseenGameRecords(records, entries, config, "client"),
            ];
            let ended = 0;
            for (const e of stop) {
              const result = await stopGameEntry(e, config, a.force ?? false, -10_000);
              if (wasEnded(result)) ended++;
              results.push(`PID ${e.proc.pid}: ${result}`);
            }
            return results.length
              ? text(`**Stopped ${ended} of ${results.length} game client(s)**\n${results.join("\n")}${notEnded}${untouched}${left}`, ended !== results.length || plan.orphans.length > 0)
              : text("No game client started by this MCP is running." + notEnded + untouched + left, plan.orphans.length > 0);
          }

          if (!stop.length) return text("No game client started by this MCP is running." + notEnded + untouched + left, plan.orphans.length > 0);
          const res: Ended[] = [];
          for (const e of stop) res.push(await endEntry(e, a.force ?? false));
          const pids = (r: Ended) => stop.filter((_, i) => res[i] === r).map((e) => e.proc.pid).join(", ");
          const line = (r: Ended, what: string) => (pids(r) ? `\n${what}: pid ${pids(r)}.` : "");
          const head = pids("running")
            ? `Game client still running (pid ${pids("running")}): retry with force=true.`
            : pids("stopped") ? `**Game closed** (pid ${pids("stopped")}).` : "No game client was stopped.";
          return text(
            head + line("exited", "Had already exited") + line("changed", "Not stopped (launch record changed)") + notEnded + untouched + left,
            !!(pids("running") || pids("changed") || plan.orphans.length)
          );
        }

        if (a.action === "status") {
          const entries = scan(clientProcesses(), { clientRoot: config.clientProfilesRoot, kind: "client" });
          const reports = entries.flatMap((e) => {
            const inst = e.cls === "own" ? e.inst : undefined;
            const dir = inst ? (inst.profileDir ? newestDir(join(inst.profileDir, "logs")) : clientLogDir(logsDir, inst.startedAt)) : undefined;
            const r = dir ? runErrors(dir) : "";
            return r ? [`**Client pid ${e.proc.pid}**\n${r}`] : [];
          });
          return text(
            `Game: ${entries.length ? `${entries.length} client(s) running, ${entries.filter((e) => e.cls === "own").length} started by this MCP` : "not running"}\n` +
            `Install: ${config.gamePath}\nLogs: ${newestClientLog(config) ?? logsDir}${entries.length ? `\n\n${instanceTable(entries)}` : ""}` +
            (reports.length ? `\n\n${reports.join("\n\n")}` : "")
          );
        }

        const dir = newestClientLog(config);
        const file = dir ? join(dir, "console.log") : "";
        if (!file || !existsSync(file)) return text(`No client logs in ${gameProfiles} or ${logsDir}.`, true);
        const tail = tailLines(file, a.lines, a.errorsOnly ? (ls) => ls.map((l) => /\((E|W|F)\)/.test(l)) : undefined);
        const shown = [...(a.errorsOnly && tail.lines.length < a.lines && tail.scanned >= TAIL_SCAN_BYTES ? [`(only the last ${TAIL_SCAN_BYTES / 1048576} MB were searched)`] : []), ...tail.lines];
        return text(`**${file}**\n\n\`\`\`\n${shown.join("\n")}\n\`\`\``);
      } catch (e) {
        return text(`game ${a.action} failed: ${e instanceof Error ? e.message : String(e)}`, true);
      } finally {
        watch?.stop();
        lock?.close();
      }
    }
  );
}
