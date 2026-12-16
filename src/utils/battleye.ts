import { execFileSync } from "node:child_process";
import { platform } from "node:os";
import { isAlive } from "./process.js";

const SERVICES = ["BEService", "BEService_x64"];
const IMAGES = SERVICES.map((s) => `${s}.exe`);
export const BE_MODULE = /^BE(Client|Server)[\w.-]*\.dll$/i;

export interface Probe {
  services(): string[];
  processes(): string[];
  modules(pid: number): string[] | undefined;
  alive(pid: number): boolean;
}

export const realProbe: Probe = {
  services() {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", `Get-Service | Where-Object Name -in ${SERVICES.join(",")} | ForEach-Object { $_.Name + ' ' + [int]$_.Status }`],
      { encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    return [...out.matchAll(/^(\w+) (\d+)\s*$/gm)].filter((m) => m[2] !== "1").map((m) => m[1]);
  },
  processes() {
    const out = execFileSync("tasklist", ["/fo", "csv", "/nh"], { encoding: "utf-8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const rows = [...out.matchAll(/^"([^"]+)","\d+"/gm)].map((m) => m[1].toLowerCase());
    if (!rows.length) throw new Error("tasklist gave no process list");
    const running = new Set(rows);
    return IMAGES.filter((i) => running.has(i.toLowerCase()));
  },
  modules(pid) {
    const out = execFileSync("tasklist", ["/m", "/fi", `PID eq ${Math.trunc(pid)}`, "/fo", "csv", "/nh"], { encoding: "utf-8", windowsHide: true });
    const row = /^"[^"]*","\d+","(.*)"\s*$/m.exec(out);
    if (!row) return undefined;
    const mods = row[1].split(",");
    if (!mods.some((m) => m.toLowerCase() === "ntdll.dll")) throw new Error("Windows would not list its modules");
    return mods;
  },
  alive: isAlive,
};

export const probe: Probe = { ...realProbe };

const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim();
const isWindows = () => platform() === "win32";

export function beBefore(p: Probe = probe): string | undefined {
  if (!isWindows()) return undefined;
  try {
    const found = [...p.services().map((s) => `service ${s}`), ...p.processes().map((i) => `process ${i}`)];
    return found.length ? `BattlEye is running (${found.join(", ")})` : undefined;
  } catch (e) {
    return `The BattlEye check could not run (${why(e)})`;
  }
}

export function beAfter(pids: number[], p: Probe = probe): { ok: true; n: number } | { ok: false; why: string } {
  if (!isWindows()) return { ok: true, n: 0 };
  let n = 0;
  for (const pid of pids) {
    try {
      const mods = p.modules(pid);
      if (!mods) {
        if (!p.alive(pid)) continue;
        return { ok: false, why: `could not list the modules of PID ${pid}` };
      }
      n++;
      const hit = mods.filter((m) => BE_MODULE.test(m));
      if (hit.length) return { ok: false, why: `BattlEye module loaded in PID ${pid} (${hit.join(", ")})` };
    } catch (e) {
      return { ok: false, why: `The BattlEye check could not list the modules of PID ${pid} (${why(e)})` };
    }
  }
  return { ok: true, n };
}

export const beOff = (n: number, none = "no started process was running") =>
  !isWindows()
    ? "BattlEye: not checked (Windows only)"
    : n
      ? `BattlEye: off (service not running; no BattlEye module in ${n} ${n === 1 ? "process" : "processes"})`
      : `BattlEye: not checked (${none} at the check)`;
