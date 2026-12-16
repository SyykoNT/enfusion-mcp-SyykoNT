const fs = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const { tmpdir, userInfo } = require("node:os");
const { dirname, isAbsolute, join, relative, resolve, sep } = require("node:path");
const { fileURLToPath } = require("node:url");

const inside = (root, path) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const realMcpHome = join(fs.realpathSync.native(userInfo().homedir), ".enfusion-mcp");
let resolvedMcpHome = realMcpHome;
try {
  resolvedMcpHome = fs.realpathSync.native(realMcpHome);
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
const tempRoot = fs.realpathSync.native(tmpdir());
const atOrInside = (root, path) => relative(root, path) === "" || inside(root, path);

function assertTemporaryStorePath(file) {
  const target = resolve(file);
  for (let current = target;; current = dirname(current)) {
    try {
      const path = resolve(fs.realpathSync.native(current), relative(current, target));
      if (atOrInside(realMcpHome, target) || atOrInside(resolvedMcpHome, path)
          || !inside(tempRoot, path) || !relative(tempRoot, path).startsWith("emcp-")) {
        throw Error(`Pak text store path is outside a disposable fixture: ${path}`);
      }
      return;
    } catch (e) {
      if (!["ENOENT", "EPERM", "EBUSY"].includes(e.code) || dirname(current) === current) throw e;
    }
  }
}

const log = process.env.MCP_TEST_STORE_AUDIT;
if (log) {
  const append = fs.appendFileSync;
  const check = (value) => {
    const path = value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? String(value) : value;
    if (typeof path !== "string" || !/(^|[\\/])(pak-text([\\/]|$)|pt-[a-f0-9]{16}\.)/i.test(path)) return;
    try { assertTemporaryStorePath(path); }
    catch (e) {
      append(log, `${e.message}\n`, "utf8");
      throw e;
    }
  };
  for (const name of [
    "mkdirSync", "openSync", "readFileSync", "writeFileSync", "appendFileSync", "renameSync", "unlinkSync", "rmSync", "rmdirSync", "utimesSync",
  ]) {
    const original = fs[name];
    fs[name] = (...args) => {
      check(args[0]);
      if (name === "renameSync") check(args[1]);
      return original(...args);
    };
  }
  syncBuiltinESMExports();
}

module.exports = { assertTemporaryStorePath };
