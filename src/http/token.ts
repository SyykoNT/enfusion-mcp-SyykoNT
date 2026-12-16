import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { MCP_HOME } from "../config.js";
import { LinkRefused, homeRead, homeWriteExclusive, inHome } from "../utils/held-files.js";

export function loadToken(dir: string = MCP_HOME): string | Promise<string> {
  const file = join(dir, "http-token");
  const refuse = (why: string) => new Error(`HTTP token file "${file}" ${why}. Not starting.`);
  const unread = (e: unknown) =>
    refuse(e instanceof LinkRefused ? `is behind or is a junction or symbolic link (${e.message})` : `cannot be created or read (${(e as NodeJS.ErrnoException).code})`);
  const checked = (text: string) => {
    const token = text.replace(/\r?\n$/, "");
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw refuse("does not hold a token (43 base64url characters)");
    return token;
  };
  if (inHome(file)) return loadHeld(file).then(checked, (e) => Promise.reject(unread(e)));
  let text: string;
  try {
    mkdirSync(dir, { recursive: true });
    if (!existsSync(file)) publish(file);
    text = readFileSync(file, "utf-8");
  } catch (e) {
    throw unread(e);
  }
  return checked(text);
}

async function loadHeld(file: string): Promise<string> {
  const there = await homeRead(file);
  if (there !== undefined) return there.toString("utf-8");
  await homeWriteExclusive(file, randomBytes(32).toString("base64url"), 0o600);
  const made = await homeRead(file);
  if (!made) throw Object.assign(new Error(`${file} disappeared`), { code: "ENOENT" });
  return made.toString("utf-8");
}

function publish(file: string): void {
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, randomBytes(32).toString("base64url"));
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}
