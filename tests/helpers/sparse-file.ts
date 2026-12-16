import { execFileSync } from "node:child_process";
import { closeSync, openSync, truncateSync } from "node:fs";

export function sparseFile(path: string, size: number): string {
  closeSync(openSync(path, "w"));
  if (process.platform === "win32") {
    execFileSync("fsutil", ["sparse", "setflag", path], { windowsHide: true, stdio: "ignore" });
    execFileSync("fsutil", ["file", "seteof", path, String(size)], { windowsHide: true, stdio: "ignore" });
  } else {
    truncateSync(path, size);
  }
  return path;
}
