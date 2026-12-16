import { lstatSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

const cwd = process.cwd();
const invocation = process.platform === "win32" ? cwd : process.env.PWD;
if (!invocation || !isAbsolute(invocation) || resolve(invocation) !== invocation || realpathSync(invocation) !== realpathSync(cwd)) {
  console.error("REFUSED: the package invocation path cannot be established without following a link");
  process.exit(1);
}
let linked;
for (let dir = invocation; ; dir = dirname(dir)) {
  if (lstatSync(dir).isSymbolicLink()) linked = dir;
  if (dirname(dir) === dir) break;
}
const dist = resolve("dist");
if (linked) {
  console.error(`REFUSED ${linked} is a junction or symbolic link, so ${dist} is not removed`);
  process.exitCode = 1;
} else if (lstatSync(dist, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(dist);
else rmSync(dist, { recursive: true, force: true });
