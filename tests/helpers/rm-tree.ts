import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { PathLike, RmOptions } from "node:fs";

const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

export function rmSync(path: PathLike, options?: RmOptions): void {
  const raw = path instanceof URL ? fileURLToPath(path) : String(path);
  if (raw.split(sep === "\\" ? /[\\/]/ : "/").includes("..")) throw new Error(`not removed: ${raw} contains a parent segment`);
  const target = resolve(raw);
  const authorized = tmpdir();
  const below = relative(authorized, target);
  if (!below || isAbsolute(below) || below.split(sep)[0] === "..") throw new Error(`not removed: ${target} is outside the fixture root`);
  const root = parse(target).root;
  let d = root;
  for (const part of relative(root, dirname(target)).split(sep).filter(Boolean)) {
    d = join(d, part);
    if (fs.lstatSync(d, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`not removed: ${target} is reached through the link ${d}`);
  }
  let ancestor = target;
  for (const _part of below.split(sep)) ancestor = dirname(ancestor);
  const expected = fs.lstatSync(authorized, { bigint: true });
  const actual = fs.lstatSync(ancestor, { bigint: true });
  if (!expected.isDirectory() || !actual.isDirectory() || expected.dev !== actual.dev || expected.ino !== actual.ino) {
    throw new Error(`not removed: ${target} is outside the fixture root`);
  }
  if (!options?.recursive) return fs.rmSync(target, options);
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) return fs.rmSync(target, options);
  remove(target, options);
}

function remove(path: string, options: RmOptions): void {
  const st = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) return fs.unlinkSync(path);
  if (st.isDirectory()) for (const name of fs.readdirSync(path)) remove(join(path, name), options);
  fs.rmSync(path, options);
}
