import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config.js";
import { dataStampLines, readDataStamps, netApiLines, firewallLines, FIREWALL_SCRIPT, type FirewallRow } from "../../src/utils/env-facts.js";

const STOCK_KEY = "HKCU\\Software\\Bohemia Interactive\\Arma Reforger Workbench\\Workbench";

describe("data build stamps", () => {
  it("warns for each stamp older than the installed Tools build", () => {
    const text = dataStampLines("1.9.0.42", { api: "1.8.0.13", wiki: "1.9" }, ["1.9.0.38"]).join("\n");
    expect(text).toMatch(/API index: built from game build 1\.8\.0\.13.*differs from the installed Tools build 1\.9\.0\.42/);
    expect(text).toMatch(/✅ Wiki snapshot: built from game build 1\.9\b/);
    expect(text).toMatch(/Native profile: 1\.9\.0\.38.*no profile for the installed Tools build 1\.9\.0\.42/);
  });

  it("is clean when every stamp matches", () => {
    const text = dataStampLines("1.9.0.42", { api: "1.9.0.42", wiki: "1.9" }, ["1.9.0.42"]).join("\n");
    expect(text).not.toMatch(/⚠|differs|no profile/);
  });

  it("says when the Tools build cannot be read", () => {
    expect(dataStampLines(undefined, { api: "1.9.0.37" }, []).join("\n")).toMatch(/Tools build unknown/);
  });

  it("reads the shipped stamps and tolerates a broken file", () => {
    expect(readDataStamps().api).toMatch(/^\d+\.\d+/);
    const bad = join(mkdtempSync(join(tmpdir(), "emcp-stamps-")), "stamps.json");
    writeFileSync(bad, "{");
    expect(readDataStamps(bad)).toEqual({});
  });
});

describe("NET API registry facts", () => {
  const base = { workbenchPort: 5775, workbenchHost: "127.0.0.1" } as Config;

  it("quotes the full registry path, the listen port and the no-auth warning", async () => {
    const text = (await netApiLines(base, async () => ({ enabled: 1 }))).join("\n");
    expect(text).toContain(`${STOCK_KEY}\\NetAPI_Enabled = 1`);
    expect(text).toContain(`${STOCK_KEY}\\NetAPI_Port = absent (default 5775)`);
    expect(text).toMatch(/listens on 5775/);
    expect(text).toMatch(/no authentication/);
  });

  it("warns when the registry port differs from the MCP port or the API is off", async () => {
    const mismatch = (await netApiLines(base, async () => ({ enabled: 1, port: 5800 }))).join("\n");
    expect(mismatch).toMatch(/listens on 5800/);
    expect(mismatch).toMatch(/port mismatch/);
    const off = (await netApiLines(base, async () => ({ enabled: 0 }))).join("\n");
    expect(off).toMatch(/does not listen.*NET API off/);
    expect(off).not.toMatch(/listens on/);
  });

  it("reports a failed read instead of throwing", async () => {
    const text = (await netApiLines(base, async () => { throw new Error("denied"); })).join("\n");
    expect(text).toMatch(/could not be read \(denied\)/);
  });

  it("gives each lane its own key and port", async () => {
    const dir = mkdtempSync(join(tmpdir(), "emcp-lanes-"));
    const file = join(dir, "lanes.json");
    writeFileSync(file, JSON.stringify({ W1: { exe: "C:\\WB\\ArmaReforgerWorkbenchSteamDiag.exe", netApiPort: 5775 }, W2: { exe: "C:\\L2\\lanew2.exe", netApiPort: 5776, identity: "Lane Two" }, W3: { exe: "C:\\L3\\lanew3.exe", netApiPort: 5777 } }));
    const config = { ...base, lane: "W2", laneNames: ["W1", "W2", "W3"], workbenchPort: 5776 } as Config;
    const read = async (key: string) => (key.includes("Lane Two") ? { enabled: 1, port: 5776 } : { enabled: 1 });
    const seen = new Set<number>();
    const text = (await netApiLines(config, read, file, seen)).join("\n");
    expect([...seen].sort()).toEqual([5775, 5776, 5777]);
    expect(text).toMatch(/Lane W1: .*Arma Reforger Workbench\\Workbench\\NetAPI_Port = absent \(default 5775\).*listens on 5775/);
    expect(text).toMatch(/Lane W2 \(this MCP\): .*Lane Two\\Workbench\\NetAPI_Port = 5776.*listens on 5776/);
    expect(text).toMatch(/Lane W3: .*registry key unknown.*port 5777/);
    expect(text).not.toMatch(/mismatch/);
  });
});

describe("firewall inbound rule", () => {
  const exe = "C:\\Tools\\ArmaReforgerWorkbenchSteamDiag.exe";
  const rule = (over: Partial<FirewallRow>): FirewallRow => ({ program: exe, action: "Allow", enabled: true, remote: ["Any"], protocol: "Any", ports: ["Any"], profile: "Any", ...over });
  const line = (rows: FirewallRow[]) => firewallLines([exe], rows, [5775]).join("\n");

  it("warns on an enabled allow rule from remote addresses", () => {
    expect(line([rule({ program: exe.toUpperCase() })])).toMatch(/⚠ .*TCP 5775 allowed from Any/);
  });

  it("does not count a block rule that misses TCP, the port or a profile", () => {
    const allow = rule({ protocol: "TCP", ports: ["5775"] });
    expect(line([rule({ action: "Block", protocol: "UDP" }), allow])).toMatch(/⚠/);
    expect(line([rule({ action: "Block", ports: ["6000-7000"] }), allow])).toMatch(/⚠/);
    expect(line([rule({ action: "Block", profile: "Public" }), allow])).toMatch(/⚠/);
    expect(line([rule({ action: "Block", protocol: "TCP", ports: ["5000-6000"] }), allow])).toMatch(/✅ .*blocked/);
  });

  it("counts a rule that applies to every program", () => {
    expect(line([rule({ program: "Any", protocol: "TCP", ports: ["5775"] })])).toMatch(/⚠ .*TCP 5775 allowed from Any/);
    expect(line([rule({ program: "Any", action: "Block" }), rule({})])).toMatch(/✅ .*blocked/);
  });

  it("warns when any checked port is allowed and blocks only when every port is covered", () => {
    const two = (rows: FirewallRow[]) => firewallLines([exe], rows, [5775, 5777]).join("\n");
    expect(two([rule({ protocol: "TCP", ports: ["5777"] })])).toMatch(/⚠/);
    expect(two([rule({ action: "Block", protocol: "TCP", ports: ["5775"] }), rule({ protocol: "TCP", ports: ["5777"] })])).toMatch(/⚠/);
  });

  it("judges each port on its own", () => {
    const two = (rows: FirewallRow[]) => firewallLines([exe], rows, [5775, 5777]).join("\n");
    expect(two([rule({ protocol: "TCP", ports: ["5777"] })])).toMatch(/⚠ .*TCP 5777 allowed from Any/);
    expect(two([rule({ ports: ["5775"], remote: ["192.0.2.1"] }), rule({ ports: ["5777"], remote: ["192.0.2.2"] })]))
      .toMatch(/TCP 5775 allowed from 192\.0\.2\.1; TCP 5777 allowed from 192\.0\.2\.2;/);
    expect(two([rule({ action: "Block", ports: ["5775"] }), rule({ action: "Block", ports: ["5777"] }), rule({})])).toMatch(/✅ .*blocked/);
  });

  it("does not count a block limited by other conditions as blocking", () => {
    expect(line([rule({ program: "Any", action: "Block", scoped: true }), rule({})])).toMatch(/⚠/);
  });

  it("names a missing rule and a loopback-only rule", () => {
    expect(line([rule({ enabled: false })])).toMatch(/no enabled inbound rule/);
    expect(line([rule({ protocol: "UDP" })])).toMatch(/no enabled inbound rule/);
    expect(line([rule({ remote: ["127.0.0.1"] })])).toMatch(/✅ .*only from 127\.0\.0\.1/);
  });

  it("reads the firewall without changing it", () => {
    expect(FIREWALL_SCRIPT).toMatch(/Get-NetFirewall/);
    expect(FIREWALL_SCRIPT).not.toMatch(/\b(Set|New|Remove|Enable|Disable)-NetFirewall/);
  });
});
