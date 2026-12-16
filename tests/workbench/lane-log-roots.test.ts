import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLaneEntry, type Config } from "../../src/config.js";
import { tempDir } from "../http/helpers.js";

const entry = (logsDir: unknown) => ({ exe: "Workbench.exe", netApiPort: 5776, logsDir });
function fixture() {
  const area = tempDir();
  const dir = (name: string) => {
    const p = join(area, name);
    mkdirSync(p, { recursive: true });
    return p;
  };
  const logs = dir("dedicated");
  const workbench = dir("Workbench profile");
  mkdirSync(join(workbench, "logs"));
  vi.stubEnv("ENFUSION_WORKBENCH_PROFILE", workbench);
  const gameProfile = dir("Game profile");
  const config = { workbenchPath: dir("Tools"), projectPath: dir("Projects"), gamePath: dir("Game"), workshopPath: dir("Game profile/addons"),
    addonsDir: dir("Addon search"), writeRoots: [dir("Addon")] } as Config;
  const file = join(area, "lanes.json");
  const bad = (lanes: object, why = "") => {
    writeFileSync(file, JSON.stringify(lanes));
    expect(() => readLaneEntry(file, "W1", () => config)).toThrow(`ENFUSION_LANES_FILE "${file}":${why}`);
  };
  return { logs, dir, bad, config, workbench, gameProfile, file };
}
afterEach(() => vi.unstubAllEnvs());

describe.runIf(process.platform === "win32")("whole lanes file validation", () => {
  it("a fresh driver accepts flat logs and the backend log directory from an earlier run", () => {
    const { logs, file, config } = fixture();
    writeFileSync(join(logs, ".emcp-lane"), "W2 logsDir");
    const folder = join(logs, "logs_2026-11-30_12-34-56");
    mkdirSync(join(folder, ".backend", "logs"), { recursive: true });
    for (const f of ["console.log", "resourceDatabase.rdb", ".backend/logs/backend.log"]) writeFileSync(join(folder, f), "prior run");
    writeFileSync(file, JSON.stringify({ W2: entry(logs) }));
    expect(readLaneEntry(file, "W2", () => config).entry?.logs?.root).toBe(logs);
  });
  it.each([null, false, 1, {}, [], "relative", "\\\\host\\share", "\\\\?\\C:\\dir", "\\\\.\\C:\\dir", 'C:\\a"b', "C:\\a,b",
    "C:\\a\nb", "C:\\a\tb", "C:\\a\x01b"])("refuses a malformed field: %j", value => fixture().bad({ W2: entry(value) }));
  it.each(["profile", "W1", "file", "absent", "missing marker", "wrong marker", "foreign", "hard link", "ancestor junction", "same lanes", "nested lanes"])("refuses %s", kind => {
    const { logs, dir, bad } = fixture();
    let path = logs;
    if (kind !== "missing marker") writeFileSync(join(logs, ".emcp-lane"), kind === "wrong marker" ? "W3 logsDir" : "W2 logsDir");
    if (kind === "profile") return bad({ W2: { ...entry(logs), profile: logs } });
    if (kind === "W1") {
      writeFileSync(join(logs, ".emcp-lane"), "W1 logsDir");
      return bad({ W1: entry(logs) });
    }
    if (kind === "file") path = join(logs, ".emcp-lane");
    if (kind === "absent") path = join(logs, "absent");
    if (kind === "foreign") writeFileSync(join(logs, "notes.txt"), "mine");
    if (kind === "hard link") {
      const d = join(logs, "logs_2026-11-30_02-00-00");
      mkdirSync(d);
      const src = join(dir("other"), "original");
      writeFileSync(src, "mine");
      linkSync(src, join(d, "console.log"));
    }
    if (kind === "ancestor junction") {
      const link = join(dir("aliases"), "link");
      symlinkSync(logs, link, "junction");
      path = join(link, "logs_2026-11-30_02-00-00");
      mkdirSync(path);
      writeFileSync(join(path, ".emcp-lane"), "W2 logsDir");
    }
    if (kind === "same lanes") return bad({ W2: entry(logs), W3: entry(logs) });
    if (kind === "nested lanes") {
      const d = join(logs, "logs_2026-11-30_02-00-00");
      mkdirSync(d);
      writeFileSync(join(d, ".emcp-lane"), "W3 logsDir");
      return bad({ W2: entry(logs), W3: entry(d) });
    }
    bad({ W2: entry(path) });
  });
  for (const name of ["Workbench profile", "Game profile", "Game", "Tools", "Game profile/addons", "Addon search", "Projects", "Addon"]) {
    it.each(["equal", "inside", "above", "case", "alias", "junction"])("refuses %s for " + name, form => {
      const { dir, bad } = fixture();
      const dest = dir(name);
      let p = form === "inside" ? dir(`${name}/subdir`) : form === "above" ? join(dest, "..") : dest;
      writeFileSync(join(p, ".emcp-lane"), "W2 logsDir");
      if (form === "case") p = p.toUpperCase();
      if (form === "alias") p += "\\.\\";
      if (form === "junction") {
        const link = join(dir("alias"), "link");
        symlinkSync(p, link, "junction");
        p = link;
      }
      bad({ W2: entry(p) }, ["alias", "junction"].includes(form) ? "" : " W2 logsDir: logsDir overlaps");
    });
  }
});
