import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, readlinkSync, lstatSync, existsSync } from "node:fs";
import { rmSync } from "../helpers/rm-tree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Config } from "../../src/config.js";
import { createTuningServer } from "../../src/tuning-server/server.js";
import { VEHICLES_SUBPATH } from "../../src/tuning-server/discover.js";

const REL = "Prefabs/Vehicles/Wheeled/M151A2/M151A2.et";
const ET = `Vehicle : "{AAAA}Base.et" {
 components {
  VehicleWheeledSimulation "{731B26FCA2F19855}" {
   Simulation Wheeled "{4D8B26DEA5F25978}" {
    Engine Engine Engine {
     MaxPower 53
    }
   }
  }
 }
}
`;

const canSymlink = (() => {
  const dir = mkdtempSync(join(tmpdir(), "tuner-link-"));
  try {
    symlinkSync(join(dir, "target"), join(dir, "link"), "file");
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe("tuning server, per-file write check", () => {
  let root: string;
  let addonDir: string;
  let carDir: string;
  let etPath: string;
  let config: Config;
  let notify: ReturnType<typeof vi.fn<(rel: string) => Promise<string | null>>>;
  const servers: ReturnType<typeof createTuningServer>[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "tuner-forbidden-"));
    addonDir = join(root, "addon");
    carDir = join(addonDir, ...VEHICLES_SUBPATH.split("/"), "Wheeled", "M151A2");
    mkdirSync(carDir, { recursive: true });
    etPath = join(carDir, "M151A2.et");
    writeFileSync(etPath, ET);
    config = { projectPath: root, gamePath: join(root, "game"), workbenchPath: join(root, "tools") } as Config;
    notify = vi.fn(async () => "told");
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", "");
  });

  afterEach(async () => {
    for (const s of servers.splice(0)) await new Promise<void>((resolve) => s.close(() => resolve()));
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  async function start(allowWrite = true): Promise<(rel?: string, method?: "GET" | "POST") => Promise<Response>> {
    const server = createTuningServer(config, addonDir, undefined, allowWrite, notify);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/vehicles/`;
    return (rel = REL, method = "POST") =>
      fetch(url + rel, method === "GET" ? {} : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ changes: { engine: { MaxPower: 75 } } }) });
  }

  it("I7: writes a vehicle in an ordinary addon folder", async () => {
    const res = await (await start())();
    expect(res.status).toBe(200);
    expect((await res.json()).written).toEqual(["Engine.MaxPower"]);
    expect(readFileSync(etPath, "utf-8")).toContain("MaxPower 75");
    expect(notify).toHaveBeenCalledWith(REL);
  });

  it("I8: refuses a vehicle under a forbidden folder inside the addon", async () => {
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", carDir);
    const res = await (await start())();
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.status).toBe("error");
    expect(body.message).toContain(`Refused: ${etPath} leads to `);
    expect(body.message).toContain(`is inside ${carDir}`);
    expect(body.message.endsWith("Nothing was written.")).toBe(true);
    expect(readFileSync(etPath, "utf-8")).toBe(ET);
    expect(readdirSync(carDir)).toEqual(["M151A2.et"]);
    expect(notify).not.toHaveBeenCalled();
  });

  it("I9: still reads that vehicle", async () => {
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", carDir);
    const res = await (await start())(REL, "GET");
    expect(res.status).toBe(200);
    expect((await res.json()).fields.MaxPower.value).toBe(53);
  });

  it("I10: refuses a junction under Prefabs/Vehicles that leads out of the addon", async () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "Out.et"), ET);
    symlinkSync(outside, join(addonDir, ...VEHICLES_SUBPATH.split("/"), "Linked"), "junction");
    const res = await (await start())(`${VEHICLES_SUBPATH}/Linked/Out.et`);
    expect(res.status).toBe(400);
    expect((await res.json()).message).toBe("Invalid vehicle path");
    expect(readFileSync(join(outside, "Out.et"), "utf-8")).toBe(ET);
    expect(readdirSync(outside)).toEqual(["Out.et"]);
    expect(notify).not.toHaveBeenCalled();
  });

  const tmpPath = () => join(carDir, ".M151A2.et.tuning-tmp");

  async function expectTempRefusal(): Promise<void> {
    const listing = readdirSync(carDir);
    const res = await (await start())();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.status).toBe("error");
    expect(body.message).toContain(tmpPath());
    expect(body.message).toContain("left untouched. Nothing was changed.");
    expect(readFileSync(etPath, "utf-8")).toBe(ET);
    expect(readdirSync(carDir)).toEqual(listing);
    expect(notify).not.toHaveBeenCalled();
  }

  it("I12a: leaves a file already at the temp path alone", async () => {
    writeFileSync(tmpPath(), "someone else's bytes");
    await expectTempRefusal();
    expect(readFileSync(tmpPath(), "utf-8")).toBe("someone else's bytes");
  });

  it.skipIf(!canSymlink)("I12b: does not follow a file symlink at the temp path", async () => {
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "outside bytes");
    symlinkSync(outside, tmpPath(), "file");
    await expectTempRefusal();
    expect(readlinkSync(tmpPath())).toBe(outside);
    expect(readFileSync(outside, "utf-8")).toBe("outside bytes");
  });

  it("I12: does not follow a dangling junction at the temp path", async () => {
    const outside = join(root, "not-there");
    symlinkSync(outside, tmpPath(), "junction");
    await expectTempRefusal();
    expect(lstatSync(tmpPath()).isSymbolicLink()).toBe(true);
    expect(existsSync(outside)).toBe(false);
  });

  it("I11: a read-only server answers read-only before any write check", async () => {
    vi.stubEnv("ENFUSION_FORBIDDEN_DIRS", carDir);
    const res = await (await start(false))();
    expect(res.status).toBe(403);
    expect((await res.json()).message).toContain("This server is read-only.");
    expect(readFileSync(etPath, "utf-8")).toBe(ET);
    expect(notify).not.toHaveBeenCalled();
  });
});
