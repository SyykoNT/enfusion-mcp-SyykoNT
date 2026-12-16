import { lstatSync, mkdtempSync, realpathSync, rmSync, type BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Environment } from "vitest";

const tempKeys = ["TEMP", "TMP", "TMPDIR"] as const;
const envKeys = [...tempKeys, "EMCP_TEST_ACL_TEMP"] as const;

function directory(path: string) {
  const parent = dirname(path);
  if (parent !== path) directory(parent);
  const stat: BigIntStats = lstatSync(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Not an unlinked directory: ${path}`);
  return stat;
}

export function ownedTemp(prefix: string, remove = rmSync) {
  const parent = realpathSync.native(dirname(prefix));
  directory(parent);
  const root = mkdtempSync(join(parent, basename(prefix)));
  const owned = directory(root);
  const cleanup = () => {
    try {
      const current = directory(root);
      if (current.dev !== owned.dev || current.ino !== owned.ino || current.birthtimeNs !== owned.birthtimeNs) {
        throw new Error("fixture root was replaced");
      }
      remove(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`Could not clean test temp ${root}:`, error);
    }
  };
  return { root, cleanup };
}

export default {
  name: "node",
  transformMode: "ssr",
  setup() {
    const saved = envKeys.map((key) => process.env[key]);
    const parent = tmpdir();
    const { root, cleanup } = ownedTemp(join(parent, "emcp-test-"));
    for (const key of tempKeys) process.env[key] = root;
    delete process.env.EMCP_TEST_ACL_TEMP;
    if (process.platform === "win32" && process.env.EMCP_TEST_ACL_FALLBACK === "1") process.env.EMCP_TEST_ACL_TEMP = root;
    return { teardown() {
      for (const [i, key] of envKeys.entries()) {
        const value = saved[i];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      cleanup();
    } };
  },
} satisfies Environment;
