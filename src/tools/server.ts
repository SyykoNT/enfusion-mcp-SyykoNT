import { lineEndingOf, rewriteFile, withLineEnding } from "../utils/rewrite-file.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { actionArg } from "../utils/action-arg.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { MCP_HOME, SERVER_DOWNLOAD_DIR, type Config } from "../config.js";
import { homeHeld, homeMkdir, homeOpen, homeReplace } from "../utils/held-files.js";
import { generateServerConfig, validateAgainstSchema } from "../templates/server-config.js";
import { gameGuidMap } from "../pak/rdb.js";
import { baseReader } from "./config-override.js";
import { readInfo } from "../pak/stack.js";
import { readGproj, resolveGproj } from "../workbench/cli.js";
import { forbiddenReason, forbiddenRoot, realPathOf } from "../utils/safe-path.js";
import { containsReal, protectedAddonOf } from "../utils/game-paths.js";
import { findPids, limitProcess, spawnDetached, newestDir, sleep, serverProcesses, isAlive, argValue, refusedArg, DISABLE_CRASH_REPORTER, NO_THROW } from "../utils/process.js";
import { fenced, resolveLogFile, runErrors, waitFor } from "../utils/logwatch.js";
import { profileLaunchLog, watchLaunch } from "../watchdog/launch.js";
import { INSTANCE_FILE, OWNER, scan, planStop, leftAloneLine, notEndedLine, instanceTable, notTouched, startedNote, writeJsonReplacing, entryGone, signalPlanned, isUnder, linkOnPath, type Entry, type Instance } from "../utils/instances.js";
import { isLiftedLane, liveWriteRefusal } from "../utils/lane-acting.js";
import { launchAddonRefusal } from "../utils/launch-addons.js";
import { exactEntry, gameCollision, gameReadRefusal, gameRows, leftIdentity, limitGameEntry, ownGameEntries, publishGameStart, spawnResult, START_BUSY, stopGameEntry, takeGameStart, unseenGameRecords, wasEnded, type StartHolder } from "../utils/generic-proc.js";
import { MISSION_ROOT, ONLINE, SETTLE_MS, coreError, laneStartBusy, launchReceipt, parseHexMask, windowsOnly } from "./mission-server.js";
import { userRegex } from "../utils/user-regex.js";
import { regexAll } from "../utils/guarded-regex.js";
import { TAIL_SCAN_BYTES, tailLines } from "../utils/log-tail.js";

const SERVER_ONLINE_SEC = 120;

const IS_WIN = process.platform === "win32";
const SERVER_APP_ID = "1874900";
const SERVER_EXE = IS_WIN ? "ArmaReforgerServer.exe" : "ArmaReforgerServer";
const SERVER_DIAG_EXE = IS_WIN ? "ArmaReforgerServerDiag.exe" : "ArmaReforgerServerDiag";
const STEAMCMD_EXE = IS_WIN ? "steamcmd.exe" : "steamcmd.sh";
const STEAMCMD_URL = IS_WIN
  ? "https://steamcdn-media.akamaihd.net/client/installer/steamcmd.zip"
  : "https://steamcdn-media.akamaihd.net/client/installer/steamcmd_linux.tar.gz";

const OWN_FLAGS = /^-(config|server|addonsdir|addons|addr|addonsrepair|addonsverify)$/i;

const listedForbidden = (p: string) => (process.env.ENFUSION_FORBIDDEN_DIRS ?? "").split(",").map((d) => d.trim()).filter(Boolean).find((d) => {
  try {
    return containsReal(realPathOf(d), realPathOf(p), { relative, join, sep });
  } catch {
    return true;
  }
});

const CONFIG_FIELDS: Record<string, (c: Record<string, any>) => unknown> = {
  name: (c) => c.game?.name, scenarioId: (c) => c.game?.scenarioId, maxPlayers: (c) => c.game?.maxPlayers, port: (c) => c.bindPort,
  password: (c) => c.game?.password, passwordAdmin: (c) => c.game?.passwordAdmin, admins: (c) => c.game?.admins,
  visible: (c) => c.game?.visible, crossPlatform: (c) => c.game?.crossPlatform, battlEye: (c) => c.game?.gameProperties?.battlEye,
  workshopMods: (c) => c.game?.mods, rconPassword: (c) => c.rcon?.password,
  autoSaveInterval: (c) => c.game?.gameProperties?.persistence?.autoSaveInterval, aiLimit: (c) => c.operating?.aiLimit,
  bindAddress: (c) => {
    const or = (v: unknown, d: unknown) => v === undefined ? d : v;
    const bind = or(c.bindAddress, "0.0.0.0");
    const all = [...new Set([bind, or(c.a2s?.address, bind), ...(c.rcon ? [or(c.rcon.address, bind)] : [])])];
    return all.length > 1 ? all : all[0];
  },
};

const canonical = (v: unknown) => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x);

function ignoredStartOptions(a: Record<string, unknown>, cfg: Record<string, any>, serverMode: boolean, generated: boolean): string[] {
  const show = (k: string, v: unknown) => /password/i.test(k) ? (v ? "(set)" : "(not set)") : v === undefined ? "nothing" : JSON.stringify(v);
  return Object.entries(CONFIG_FIELDS).filter(([k]) => a[k] !== undefined).flatMap(([k, get]) => {
    if (serverMode) {
      if (k === "scenarioId" || k === "port" || (k === "bindAddress" && a[k] === "127.0.0.1")) return [];
      return [`${k}: given ${show(k, a[k])}, -server mode ${k === "bindAddress" ? 'binds "127.0.0.1"' : "does not use it"}`];
    }
    return generated || canonical(a[k]) === canonical(get(cfg)) ? [] : [`${k}: given ${show(k, a[k])}, server.json has ${show(k, get(cfg))}`];
  });
}

const fullPath = (p: string) => IS_WIN ? /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/]+)/.test(p) : isAbsolute(p);

const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

export function unpack(archive: string, dir: string): void {
  const tar = IS_WIN ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-xf", archive, "-C", dir], { windowsHide: true });
}

async function ensureSteamcmd(config: Config): Promise<string> {
  const exe = join(config.steamcmdPath, STEAMCMD_EXE);
  if (existsSync(exe)) return exe;
  await homeMkdir(config.steamcmdPath);
  const res = await fetch(STEAMCMD_URL);
  if (!res.ok) throw new Error(`Downloading SteamCMD failed: HTTP ${res.status}`);
  const archive = join(config.steamcmdPath, IS_WIN ? "steamcmd.zip" : "steamcmd.tar.gz");
  const bytes = Buffer.from(await res.arrayBuffer());
  await homeReplace(archive, bytes, { outside: () => void rewriteFile(archive, bytes) });
  await homeHeld(config.steamcmdPath, () => unpack(archive, config.steamcmdPath));
  if (!existsSync(exe)) throw new Error(`SteamCMD archive did not contain ${STEAMCMD_EXE}`);
  return exe;
}

function loadSchema(config: Config): Record<string, any> | null {
  const t = baseReader(config)("backend/DSConfigSchema.json");
  return t ? JSON.parse(t) : null;
}

export function serverLogsDir(config: Config): string {
  return join(config.serverProfilePath, "logs");
}

function tail(file: string, lines: number, filter?: RegExp): string {
  if (!existsSync(file)) return "(no log yet)";
  const r = tailLines(file, lines, filter && ((ls) => regexAll(filter, ls)));
  const short = filter && r.lines.length < lines && r.scanned >= TAIL_SCAN_BYTES ? `(only the last ${TAIL_SCAN_BYTES / 1048576} MB were searched)\n` : "";
  return short + r.lines.join("\n");
}

export function listScenarios(config: Config): Array<{ id: string; name: string }> {
  const read = baseReader(config);
  const out: Array<{ id: string; name: string }> = [];
  for (const e of gameGuidMap(config.gamePath).values()) {
    if (!/^Missions\/[^/]+\.conf$/i.test(e.path)) continue;
    const t = read(e.path) ?? "";
    if (!/SCR_MissionHeader|MissionHeader/.test(t.slice(0, 300))) continue;
    out.push({ id: `{${e.guid}}${e.path}`, name: t.match(/m_sName\s+"([^"]+)"/)?.[1] ?? "" });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

const sameDir = (a: string | undefined, b: string) => !!a && relative(resolve(a), resolve(b)) === "";

const STOPPED = new Set(["forced (force=true)", "closed on request"]);
const isStopped = (method: string) => STOPPED.has(method) || method.startsWith("forced after ");
const hadExited = (method: string) => method === "exited" || method === "exited (PID reused)";

async function stopServer(e: Entry, force: boolean, graceSec: number): Promise<{ method: string; seconds: number }> {
  const pid = e.proc.pid;
  const t0 = Date.now();
  const waitGone = async (ms: number) => {
    for (const end = Date.now() + ms; !entryGone(e) && Date.now() < end; ) await sleep(500);
    return entryGone(e);
  };
  const exited = () => (isAlive(pid) ? "exited (PID reused)" : "exited");
  const done = (method: string) => ({ method, seconds: (Date.now() - t0) / 1000 });
  const first = signalPlanned(e, force);
  if (first === "exited") return done(exited());
  if (first === "changed") return done("not stopped (launch record changed)");
  if (force) {
    const gone = await waitGone(10_000);
    return done(!gone ? "still running" : first === "not sent" ? exited() : "forced (force=true)");
  }
  const closed = first === "sent";
  if (await waitGone(graceSec * 1000)) return done(closed ? "closed on request" : exited());
  const second = signalPlanned(e, true);
  if (second === "exited") return done(closed ? "closed on request" : exited());
  if (second === "changed") return done("still running");
  if (!(await waitGone(10_000))) return done("still running");
  return done(second === "sent" ? `forced after ${graceSec} s grace` : closed ? "closed on request" : exited());
}

export function registerServer(server: McpServer, config: Config): void {
  server.registerTool(
    "server",
    {
      description:
        "Default action: status. Run an Arma Reforger dedicated server locally for testing mods: 'install'/'update' (SteamCMD, anonymous, app 1874900; " +
        "downloads SteamCMD itself), 'config' (write server.json from options, validated against the game's own schema), " +
        "'validate' (check any server.json), 'start' (with local packed addons and/or Workshop mods), 'stop', 'status', " +
        "'logs' (tail / errors only), 'scenarios' (all scenario IDs of the game). " +
        "`game stop`, `server stop` and `mission_server stop` never end a process started by an earlier MCP session; they name each one with its PID, to be ended by hand. " +
        "Every server it starts runs with -noThrow (Bohemia documents it as disabling error dialogs), and the start and status replies report the run's script exceptions (VM exceptions) and crash.log when it has any. " +
        "stop is refused under an HTTP profile. " +
        "start takes an optional hex cpuMask that pins the server to those cores at BelowNormal priority; if that fails, the server just started is not ended by this call: the reply gives its PID, keeps its record, and says to end it with `server stop` when the process is confirmed, or says it could not be confirmed as the one this call started. A server whose launch record cannot be written is not ended by this call either: the reply gives its PID, says a confirmed process must be ended by hand, and for an unconfirmed PID only reports it, with a note to check that the process at that PID is the one you started before ending it by hand. " +
        "Start replies report the recorded PID and OS creation time when available. There is no background process watcher; use status or logs for diagnostics and stop for a manual stop. " +
        "For a mission on unpacked addons that needs its Mission Header, use mission_server; `server` runs packed builds or a server.json.",
      inputSchema: {
        action: actionArg(["install", "update", "config", "validate", "start", "stop", "status", "logs", "scenarios"], "status"),
        configPath: z.string().optional().describe("(start/validate/config) server.json path. Default <serverProfilePath>/server.json. config/start replace only that default; any other path must not exist yet"),
        name: z.string().optional().describe("(config/start) Server name"),
        scenarioId: z.string().optional().describe("(config/start) e.g. {ECC61978EDCC2B5A}Missions/23_Campaign.conf (see action scenarios)"),
        maxPlayers: z.number().int().min(1).max(256).optional(),
        port: z.number().int().optional().describe("UDP game port (default 2001)"),
        password: z.string().optional(),
        passwordAdmin: z.string().optional().describe("Admin login password (#login in chat)"),
        admins: z.array(z.string()).optional().describe("Admin identity IDs"),
        visible: z.boolean().optional().describe("List in the server browser (default false)"),
        crossPlatform: z.boolean().optional(),
        battlEye: z.boolean().optional(),
        workshopMods: z.array(z.object({ modId: z.string(), name: z.string().optional(), version: z.string().optional() })).optional()
          .describe("(config/start) Published Workshop mods to download and load"),
        rconPassword: z.string().optional().describe("Enable RCON with this password"),
        autoSaveInterval: z.number().optional().describe("Persistence autosave interval in minutes"),
        aiLimit: z.number().int().optional(),
        bindAddress: z.string().ip({ version: "v4" }).optional().describe("(config/start) IPv4 the game, A2S and RCON sockets bind to (default 0.0.0.0, every interface; 127.0.0.1 keeps a local test server on this PC only)"),
        addons: z.array(z.string()).optional()
          .describe("(start) Local addon folder names to load from their packed build (run `mod` build first)"),
        cpuMask: z.string().optional().describe("(start) Hex CPU mask for the server, e.g. 0x3000: it runs on those cores at BelowNormal priority. Refused when it is not hex, is zero or names a core this PC does not have"),
        extraArgs: z.array(z.string()).optional().describe("(start) Extra server CLI args, e.g. ['-maxFPS','60']. Refused: -config, -server, -addr, -addonsDir, -addons (the tool sets them), -addonsRepair, -addonsVerify, and write-path flags such as -profile and -addonDownloadDir"),
        force: z.boolean().optional().describe("(stop) Kill at once instead of asking first. Still only servers this MCP started"),
        instance: z.string().optional().describe("(stop) Instance name; default all servers this MCP started (the single instance is 'default')"),
        graceSec: z.number().min(0).max(120).default(10).describe("(stop) Seconds to wait after the close request (sent or not) before the forced end"),
        adoptOrphans: z.boolean().optional().describe("(stop) A stop always names each server left by an ended MCP session under this MCP's server profile, on this lane (same NET API port), with its PID and never ends it. adoptOrphans adds only the Left alone lines for such servers of another lane or with no lane in the record, and with `instance` it makes a named orphan of this lane reported instead of refused"),
        lines: z.number().int().min(1).max(2000).default(80).describe("(logs) Lines to show"),
        errorsOnly: z.boolean().optional().describe("(logs) Only (E)/(W)/(F) lines"),
        filter: z.string().optional().describe("(scenarios/logs) Regex filter"),
      },
    },
    async (a) => {
      const lane = isLiftedLane(config);
      if (a.action === "stop" && config.profile !== undefined) return text("**Not stopped.** server stop does not run in profile mode (HTTP profiles); end it by hand.", true);
      const refused = lane && (a.action === "start" || a.action === "stop") && gameReadRefusal(config);
      if (refused) return text(refused, true);
      let lock: StartHolder | undefined;
      let watch: ReturnType<typeof watchLaunch> | undefined;
      try {
        const exe = join(config.serverPath, SERVER_EXE);
        const defaultCfg = join(config.serverProfilePath, "server.json");
        const cfgPath = a.action === "start" ? resolve(a.configPath ?? defaultCfg) : a.configPath ?? defaultCfg;

        if (a.action === "install" || a.action === "update") {
          if (lane) return text("Refused: use the W1 Workbench session or no lane for server install and update.", true);
          if (/[\\/]steamapps[\\/]common[\\/]/i.test(resolve(config.serverPath) + "/")) {
            return text(`Refused: ${config.serverPath} is a Steam client install. Update it from Steam, or set ENFUSION_SERVER_PATH to a folder of its own for SteamCMD, for example ${join(MCP_HOME, "server")}.`, true);
          }
          for (const dir of [config.serverPath, config.steamcmdPath]) {
            if (!fullPath(dir)) return text(`Refused: ${dir} is not an absolute path. Nothing was downloaded or started.`, true);
            const denied = listedForbidden(dir);
            if (denied) return text(`Refused: ${dir} is inside ${denied} (ENFUSION_FORBIDDEN_DIRS). Nothing was downloaded or started.`, true);
          }
          const steamcmd = await ensureSteamcmd(config);
          await homeMkdir(config.serverPath);
          const log = join(config.steamcmdPath, "install-server.log");
          await homeReplace(log, "");
          const pid = await homeOpen(log, () => spawnDetached(steamcmd, ["+force_install_dir", config.serverPath, "+login", "anonymous", "+app_update", SERVER_APP_ID, "validate", "+quit"], config.steamcmdPath, log));
          return text(
            `**Server ${a.action} started** (SteamCMD pid ${pid}) → \`${config.serverPath}\`\n\n` +
            `The download is several GB and runs in the background. Follow it with \`server status\`; ` +
            `it is done when \`${SERVER_EXE}\` exists and the log says "Success! App '${SERVER_APP_ID}' fully installed".\nLog: ${log}`
          );
        }

        if (a.action === "scenarios") {
          const re = a.filter ? userRegex(a.filter, "i") : null;
          const all = listScenarios(config);
          const hits = re ? regexAll(re, all.flatMap((s) => [s.id, s.name])) : [];
          const list = all.filter((_, i) => !re || hits[2 * i] || hits[2 * i + 1]);
          return text(`**${list.length} scenarios**\n\n${list.map((s) => `- \`${s.id}\`${s.name ? `: ${s.name}` : ""}`).join("\n")}`);
        }

        if (a.action === "validate") {
          if (!existsSync(cfgPath)) return text(`Not found: ${cfgPath}`, true);
          const schema = loadSchema(config);
          if (!schema) return text("Could not read backend/DSConfigSchema.json from the game data.", true);
          let json: unknown;
          try { json = JSON.parse(readFileSync(cfgPath, "utf-8")); } catch (e) { return text(`Invalid JSON: ${e}`, true); }
          const errs = validateAgainstSchema(json, schema);
          return text(errs.length ? `**${errs.length} problem(s)** in ${cfgPath}\n\n${errs.map((e) => `- ${e}`).join("\n")}` : `**Valid**: ${cfgPath} matches the server schema.`, errs.length > 0);
        }

        const pin = a.action === "start" && a.cpuMask !== undefined ? parseHexMask(a.cpuMask) : undefined;
        if (pin !== undefined) {
          const bad = windowsOnly("cpuMask") ?? (pin ? coreError("cpuMask", pin) : "cpuMask must be given as a hex mask, for example 0x3000");
          if (bad) return text(bad, true);
        }

        if (a.action === "start") {
          const start = await takeGameStart();
          if (start === "busy") return text(START_BUSY, true);
          lock = start;
          if (!fullPath(config.serverProfilePath)) return text(`**Server not started**: the server profile folder ${config.serverProfilePath} is not an absolute path. Nothing was written or started.`, true);
          for (const dir of [config.serverProfilePath, SERVER_DOWNLOAD_DIR]) {
            const denied = listedForbidden(dir);
            if (denied) return text(`**Server not started**: ${dir} is inside ${denied} (ENFUSION_FORBIDDEN_DIRS). Nothing was written or started.`, true);
          }
          const prot = protectedAddonOf(config, join(config.serverProfilePath, INSTANCE_FILE));
          if (prot) return text(`**Server not started**: ${config.serverProfilePath} is inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS). Nothing was written or started.`, true);
          const link = linkOnPath(config.serverProfilePath);
          if (link) return text(`${link} is a junction or symbolic link, so no server profile folder is made under it. Nothing was started. Remove the link.`, true);
        }

        let generated: string | undefined;
        if (a.action === "config" || (a.action === "start" && !a.addons?.length && (a.name || a.scenarioId || !existsSync(cfgPath)))) {
          const json = generateServerConfig({
            name: a.name ?? "Enfusion MCP test server",
            scenarioId: a.scenarioId, maxPlayers: a.maxPlayers, port: a.port, password: a.password,
            passwordAdmin: a.passwordAdmin, admins: a.admins, visible: a.visible, crossPlatform: a.crossPlatform,
            battlEye: a.battlEye, mods: a.workshopMods, rconPassword: a.rconPassword, autoSaveInterval: a.autoSaveInterval, aiLimit: a.aiLimit, bindAddress: a.bindAddress,
          });
          const schema = loadSchema(config);
          const errs = schema ? validateAgainstSchema(JSON.parse(json), schema) : [];
          if (errs.length) return text(`Generated config is invalid:\n${errs.map((e) => `- ${e}`).join("\n")}`, true);
          const own = sameDir(cfgPath, defaultCfg);
          const root = own ? listedForbidden(cfgPath) : forbiddenRoot(config, cfgPath);
          const prot = protectedAddonOf(config, cfgPath);
          const refuse = !own && existsSync(cfgPath) ? `${cfgPath} already exists and is not this MCP's server.json`
            : root ? `${cfgPath} ${forbiddenReason(cfgPath, root)}`
            : prot ? `${cfgPath} is inside the protected addon ${prot} (ENFUSION_PROTECTED_ADDONS)`
            : "";
          if (refuse) return text(`**server.json not written**: ${refuse}. Omit configPath or pass a new file path.\n\n\`\`\`json\n${json}\n\`\`\``, true);
          const live = own ? undefined : liveWriteRefusal(config, join(cfgPath, ".."), cfgPath);
          if (live) return text(`**server.json not written**: ${live}`, true);
          if (a.action === "config") {
            const eol = lineEndingOf(cfgPath);
            if (lane) {
              const start = await takeGameStart();
              if (start === "busy") return text(START_BUSY, true);
              lock = start;
              const collision = await gameCollision(config, { paths: [cfgPath] });
              if (collision || !lock.alive()) return text(`**server.json not written**: ${collision ?? "the game start lock ended"}.`, true);
              await writeJsonReplacing(cfgPath, JSON.parse(json), { what: "server.json" });
            } else {
              await homeMkdir(dirname(cfgPath));
              await homeReplace(cfgPath, withLineEnding(json, eol));
            }
            return text(`**server.json written** → \`${cfgPath}\`${schema ? " (schema-valid)" : ""}\n\n\`\`\`json\n${json}\n\`\`\``);
          }
          generated = json;
        }

        if (a.action === "start") {
          const badArg = refusedArg(a.extraArgs ?? [], OWN_FLAGS);
          if (badArg) return text(`extraArgs may not contain ${badArg}: the tool sets -config or -server, -addr, -addonsDir, -addons and -addonDownloadDir itself; -addonsRepair, -addonsVerify, write-path flags (-profile, -logsDir, -addonTempDir, -saveDir, -cfg) and quotes are refused.`, true);
          if (!existsSync(exe)) return text(`Dedicated server not installed at ${config.serverPath}. Run \`server install\` first (or set ENFUSION_SERVER_PATH).`, true);
          if (lane) {
            const { rows, unknown } = await gameRows(config, "server");
            const local = ownGameEntries(rows, config, "server").filter((e) => exactEntry(e, config) && !e.incomplete);
            const busy = laneStartBusy(local, unknown);
            if (busy) return text(busy, true);
          } else {
            const busy = scan(serverProcesses()).filter((e) => e.cls === "own" || sameDir(argValue(e.proc.cmd, "-profile"), config.serverProfilePath));
            if (busy.length) return text(`A dedicated server using ${config.serverProfilePath} is already running (pid ${busy.map((e) => e.proc.pid).join(", ")}). Run \`server stop\` first.`, true);
          }
          const args = ["-profile", config.serverProfilePath, "-maxFPS", "60", "-logStats", "60000", NO_THROW, DISABLE_CRASH_REPORTER];
          const guids: string[] = [];
          for (const name of a.addons ?? []) {
            const gproj = resolveGproj(config, name);
            const id = gproj ? readGproj(gproj).id || name : name;
            const packed = join(config.packedPath, id);
            if (!existsSync(join(packed, "data.pak"))) return text(`Addon "${name}" has no packed build in ${packed}. Run \`mod\` action build first.`, true);
            const g = readdirSync(packed).find((f) => f.endsWith(".gproj"));
            const built = readInfo(join(packed, g!)).guid;
            if (!/^[0-9A-F]{16}$/.test(built)) return text(`Addon "${name}": the packed build in ${packed} has no readable GUID. Run \`mod\` action build to rebuild it. Nothing was started.`, true);
            const want = gproj ? readInfo(gproj).guid : "";
            if (want && built !== want) return text(`Addon "${name}": the packed build in ${packed} has GUID ${built}, the project ${gproj} has ${want}. Run \`mod\` action build to rebuild it. Nothing was started.`, true);
            guids.push(built);
          }
          let note = "";
          const cfg = generated ? JSON.parse(generated) : existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf-8")) : {};
          let port: number = cfg.bindPort ?? 2001;
          const ignored = ignoredStartOptions(a, cfg, guids.length > 0, !!generated);
          if (ignored.length) {
            return text(`**Server not started**: these start options would be ignored:\n${ignored.map((l) => `- ${l}`).join("\n")}\n\n` +
              (guids.length ? "With local addons the server runs in -server mode, where only scenarioId and port apply. " : `Pass name or scenarioId to write a new ${cfgPath} from the options, or change it with \`server config\`. `) +
              "Nothing was written or started.", true);
          }
          if (guids.length) {
            const scenario = a.scenarioId ?? cfg.game?.scenarioId;
            if (!scenario) return text("Local addons need a scenario: pass scenarioId (see `server scenarios`) or write one with `server config`.", true);
            port = a.port ?? port;
            args.unshift("-server", scenario, "-addr", `127.0.0.1:${port}`);
            args.push("-addonsDir", config.packedPath, "-addons", guids.join(","));
            note = "\n\nStarted in -server mode because local addons cannot be loaded through -config. Only the scenario and port from server.json apply.";
          } else {
            args.unshift("-config", cfgPath);
          }
          args.push("-addonDownloadDir", SERVER_DOWNLOAD_DIR, ...(a.extraArgs ?? []));
          const instance = join(config.serverProfilePath, INSTANCE_FILE);
          const collision = await gameCollision(config, { paths: [config.serverProfilePath, cfgPath, instance], port });
          if (collision) return text(`**Server not started**: ${collision}. Nothing was written or started.`, true);
          if (!lock?.alive()) return text("Game start lock ended before the first write. Nothing was written or started.", true);
          const missing = launchAddonRefusal(config.serverPath, args);
          if (missing) return text(`**Server not started**: ${missing}`, true);
          if (generated) {
            const linked = linkOnPath(cfgPath);
            if (linked) return text(`**server.json not written**: ${linked} is a junction or symbolic link. Nothing was started.`, true);
            await writeJsonReplacing(cfgPath, JSON.parse(generated), { what: "server.json" });
          }
          await homeMkdir(config.serverProfilePath);
          await homeMkdir(SERVER_DOWNLOAD_DIR);
          const started = Date.now();
          const diagExe = join(config.serverPath, SERVER_DIAG_EXE);
          const runExe = existsSync(diagExe) ? diagExe : exe;
          const { pid, created } = spawnResult(await lock.spawn({ exe: runExe, args, cwd: config.serverPath, hide: lane }));
          watch = watchLaunch({ pid, created, exe: runExe }, { headless: true, log: profileLaunchLog(config.serverProfilePath, started), online: ONLINE });
          const record: Instance = {
            kind: "server", name: "default", pid, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt,
            startedAt: started, created, exe: runExe, port, profileDir: config.serverProfilePath, netApiPort: config.workbenchPort,
          };
          const unrecorded = await publishGameStart(lock, instance, record, created);
          lock.close();
          lock = undefined;
          if (unrecorded) {
            await watch.finish();
            return text(`**Server not recorded** (pid ${pid}): ${unrecorded}`, true);
          }
          if (pin && !(lane ? await limitGameEntry(record, instance, config, pin) : limitProcess(pid, pin))) {
            await watch.finish();
            return text(`**Server start failed**: cpuMask 0x${pin.toString(16)} could not be applied to server PID ${pid}. ${startedNote(record, created, true, "server stop")}`, true);
          }
          const w = await watch.race(waitFor({
            log: () => resolveLogFile({ dir: serverLogsDir(config), file: "console", newerThan: started - 5000 }),
            patterns: [{ name: "online", regex: ONLINE }],
            failPatterns: [],
            from: "start",
            pid,
            signal: watch.signal,
            timeoutMs: SERVER_ONLINE_SEC * 1000,
          }));
          await watch.finish();
          if (w.status === "matched" && isAlive(pid)) await sleep(SETTLE_MS);
          const logDir = newestDir(serverLogsDir(config), started - 5000);
          const alive = isAlive(pid);
          const errors = logDir ? runErrors(logDir) : "";
          const state = !alive
            ? "exited early"
            : w.status === "matched" ? `online after ${w.elapsedSec.toFixed(0)} s` : `running, not online after ${SERVER_ONLINE_SEC} s (\`server status\` shows more)`;
          return text(
            `**Server ${state}** (pid ${pid})\n\nCommand: ${basename(runExe)} ${args.join(" ")}\n` +
            (pin ? `CPU: cpuMask 0x${pin.toString(16)} applied, BelowNormal\n` : "") +
            `${launchReceipt(record)}\n` +
            (logDir ? `Logs: ${logDir}\n\n${fenced(tail(join(logDir, "console.log"), 25))}` : "") +
            (errors && `\n\n${errors}`) +
            `\n\nJoin from the game: \`game launch\` with connect=127.0.0.1:${port} (and the same local addons).${note}`,
            !alive
          );
        }

        if (a.action === "stop") {
          const laneRows = lane ? await gameRows(config, "server") : undefined;
          const entries = (laneRows ? ownGameEntries([...laneRows.rows, ...laneRows.unknown], config, "server") : scan(serverProcesses(), { kind: "server" }))
            .filter((e) => !(e.file && isUnder(e.file, MISSION_ROOT)));
          const plan = planStop(entries, { instance: a.instance, adoptOrphans: a.adoptOrphans, roots: [config.serverProfilePath], netApiPort: config.workbenchPort });
          const others = entries.filter((e) => !plan.stop.includes(e) && !plan.orphans.includes(e));
          const untouched = notTouched(others, "server");
          const left = leftAloneLine(plan);
          const notEnded = notEndedLine(plan.orphans, (e) => `${e.inst!.name} (pid ${e.proc.pid})`);
          if (lane) {
            const stopLock = await takeGameStart();
            if (stopLock === "busy") return text("Game start lock is busy. No server was stopped.", true);
            lock = stopLock;
            const skipped = others.filter((e) => e.inst?.netApiPort === config.workbenchPort && e.inst.ownerPid === OWNER.pid && (!a.instance || e.inst.name === a.instance));
            const results = [
              ...skipped.map((e) => `PID ${e.proc.pid}: ${leftIdentity(e.proc.pid, e.inst?.created)}`),
              ...unseenGameRecords([join(config.serverProfilePath, INSTANCE_FILE)], entries, config, "server", a.instance),
            ];
            let ended = 0;
            for (const e of plan.stop) {
              const result = await stopGameEntry(e, config, a.force ?? false, a.graceSec * 1000);
              if (wasEnded(result)) ended++;
              results.push(`PID ${e.proc.pid}: ${result}`);
            }
            if (results.length) return text(`**Stopped ${ended} of ${results.length} server(s)**\n${results.join("\n")}${notEnded}${untouched}${left}`, ended !== results.length || plan.orphans.length > 0);
          }
          if (plan.error) return text(plan.error + untouched, true);

          if (!plan.stop.length) return text("No server started by this MCP is running." + notEnded + untouched + left, plan.orphans.length > 0);
          const rows: string[] = [];
          let stopped = 0, exited = 0, failed = 0;
          for (const e of plan.stop) {
            const r = await stopServer(e, a.force ?? false, a.graceSec);
            if (isStopped(r.method)) stopped++;
            else if (hadExited(r.method)) exited++;
            else failed++;
            rows.push(`| ${e.inst!.name} | ${e.proc.pid} | ${e.cls} | ${r.method} | ${r.seconds.toFixed(1)} | ${newestDir(join(dirname(e.file!), "logs")) ?? ""} |`);
          }
          return text(
            `**Stopped ${stopped} of ${rows.length} server(s)${exited ? `, ${exited} had already exited` : ""}**\n\n| instance | pid | class | method | seconds | log |\n|---|---|---|---|---|---|\n${rows.join("\n")}${notEnded}${untouched}${left}`,
            failed > 0 || plan.orphans.length > 0
          );
        }

        if (a.action === "status") {
          const entries = scan(serverProcesses(), { kind: "server" });
          const logDir = newestDir(serverLogsDir(config));
          const errors = logDir ? runErrors(logDir) : "";
          const installLog = join(config.steamcmdPath, "install-server.log");
          const installing = findPids(STEAMCMD_EXE).length > 0;
          return text([
            `**Dedicated server**`,
            `- Installed: ${existsSync(exe) ? `yes (${config.serverPath})` : "no: `server install`"}`,
            `- SteamCMD: ${installing ? "running (install/update in progress)" : existsSync(join(config.steamcmdPath, STEAMCMD_EXE)) ? "present" : "not downloaded"}`,
            `- Running: ${entries.length ? `${entries.length} server(s) on this PC, ${entries.filter((e) => e.cls === "own").length} started by this MCP` : "no"}`,
            `- Config: ${existsSync(cfgPath) ? cfgPath : "none yet (`server config`)"}`,
            `- Profile: ${config.serverProfilePath}`,
            logDir ? `- Latest log: ${logDir}` : "",
            errors && `\n${errors}`,
            existsSync(installLog) ? `\nInstall log (last lines):\n${fenced(tail(installLog, 8))}` : "",
            entries.length ? `\n${instanceTable(entries)}` : "",
          ].filter(Boolean).join("\n"));
        }

        if (a.action === "logs") {
          const logDir = newestDir(serverLogsDir(config));
          if (!logDir) return text(`No server logs in ${serverLogsDir(config)} yet.`, true);
          const re = a.errorsOnly ? /\((E|W|F)\)/ : a.filter ? userRegex(a.filter, "i") : undefined;
          return text(`**${join(logDir, "console.log")}**\n\n${fenced(tail(join(logDir, "console.log"), a.lines, re))}`);
        }

        return text(`Unknown action ${a.action}`, true);
      } catch (e) {
        return text(`server ${a.action} failed: ${e instanceof Error ? e.message : String(e)}`, true);
      } finally {
        watch?.stop();
        lock?.close();
      }
    }
  );
}
