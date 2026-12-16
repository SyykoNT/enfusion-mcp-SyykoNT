import { describe, it, expect, afterAll, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { rmSync } from "../helpers/rm-tree.js";
import { buildTestPak } from "./test-pak.js";

const hooks = vi.hoisted(() => ({ rename: undefined as ((from: string) => void) | undefined, remove: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs", async (orig) => {
  const m = await orig<typeof import("node:fs")>();
  return {
    ...m,
    renameSync: (from: string, to: string) => (hooks.rename?.(from), m.renameSync(from, to)),
    rmSync: (path: string, o?: object) => (hooks.remove?.(path), m.rmSync(path, o)),
  };
});
const { readLayerText } = await import("../../src/pak/text-store.js");
const { makeLayer } = await import("../../src/pak/stack.js");
const { heldSeam } = await import("../../src/utils/held-files.js");

const root = mkdtempSync(join(tmpdir(), "emcp-leaf-"));
const layerText = (l: ReturnType<typeof layer>, { dir }: { dir: string }) => readLayerText(l, { dir, home: dirname(dir) });
afterAll(() => rmSync(root, { recursive: true, force: true }));
function layer(name: string) {
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, "data.pak"), buildTestPak([{ path: "Scripts/Game/A.c", content: "class A {\n}\n", compress: true }]));
  return makeLayer({ id: name, guid: "ABCDEF0123456789", title: name, source: "workshop", dir }, 0);
}

describe.runIf(process.platform === "win32")("text store leaf acts", () => {
  it("F9: failed offsets publication keeps an identical-bytes replacement for the published text", async () => {
    const store = join(root, "store-rollback");
    let text = "";
    heldSeam.before = (c) => {
      if (c.op !== "stage" || !String(c.name).endsWith(".offsets")) return;
      const offsets = join(store, String(c.name));
      text = offsets.replace(/\.offsets$/, ".text");
      renameSync(text, text + ".previous");
      writeFileSync(text, readFileSync(text + ".previous"));
      writeFileSync(offsets, "competing offsets");
    };
    try {
      const result = await layerText(layer("Rollback"), { dir: store });
      expect(result.note).toMatch(/offsets.*appeared/);
    } finally {
      heldSeam.before = undefined;
    }
    expect(readFileSync(text)).toEqual(readFileSync(text + ".previous"));
  });

  it("F11: prune removes old holder temps and keeps recent ones", async () => {
    const store = join(root, "store-prune");
    mkdirSync(store);
    const old = join(store, ".emcp-tmp-" + "a".repeat(32));
    const fresh = join(store, ".emcp-tmp-" + "b".repeat(32));
    writeFileSync(old, "old");
    writeFileSync(fresh, "fresh");
    utimesSync(old, new Date(0), new Date(0));
    await layerText(layer("Prune"), { dir: store });
    expect(existsSync(old)).toBe(false);
    expect(readFileSync(fresh, "utf8")).toBe("fresh");
  });

  it("G4: a file put at a temporary name before its rename is never published", async () => {
    const store = join(root, "store1");
    hooks.rename = (from) => writeFileSync(from, "foreign");
    try {
      await layerText(layer("One"), { dir: store });
    } finally {
      hooks.rename = undefined;
    }
    const files = readdirSync(store);
    expect(files).toHaveLength(2);
    for (const f of files) expect(readFileSync(join(store, f), "utf-8")).not.toBe("foreign");
  });

  it("G4: a lock that another process made right before this one removes its own is kept", async () => {
    const store = join(root, "store2");
    let lock = "";
    const swap = (path: string) => {
      if (lock || !path.endsWith(".lock")) return;
      lock = path;
      writeFileSync(path, "999999");
    };
    hooks.remove = swap;
    heldSeam.before = (c) => {
      if (c.op === "remove" && String(c.name).endsWith(".lock")) swap(join(store, basename(String(c.name))));
    };
    try {
      await layerText(layer("Two"), { dir: store });
    } finally {
      hooks.remove = undefined;
      heldSeam.before = undefined;
    }
    expect(lock).not.toBe("");
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf-8")).toBe("999999");
  });
});
