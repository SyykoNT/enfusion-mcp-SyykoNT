import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const samePath = (a: string, b: string) => process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
if ((import.meta as ImportMeta & { main?: boolean }).main ??
    (process.argv[1] && samePath(resolve(process.argv[1]), fileURLToPath(import.meta.url)))) {
  process.stderr.write("proc-watch: background watching is disabled\n");
  process.exitCode = 1;
}
