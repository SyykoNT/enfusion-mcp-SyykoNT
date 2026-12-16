import { execFileSync } from "node:child_process";

export interface PythonCommand {
  cmd: string;
  args: string[];
  version: string;
}

let cached: PythonCommand | null | undefined;

export function findPython(): PythonCommand | null {
  if (cached !== undefined) return cached;
  const candidates: [string, string[]][] = [];
  if (process.env.ENFUSION_PYTHON) candidates.push([process.env.ENFUSION_PYTHON, []]);
  if (process.platform === "win32") candidates.push(["py", ["-3"]]);
  candidates.push(["python", []], ["python3", []]);

  for (const [cmd, args] of candidates) {
    try {
      const out = execFileSync(cmd, [...args, "--version"], {
        encoding: "utf-8",
        windowsHide: true,
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const m = /Python (\d+)\.(\d+)\.(\d+)/.exec(out);
      if (m && Number(m[1]) === 3 && Number(m[2]) >= 11) {
        return (cached = { cmd, args, version: `${m[1]}.${m[2]}.${m[3]}` });
      }
    } catch {
    }
  }
  return (cached = null);
}
