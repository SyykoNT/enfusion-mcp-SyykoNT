import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNER, pidInstanceFile } from "../../src/utils/instances.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";

export const OWN_CMD = "ArmaReforgerWorkbenchSteamDiag.exe";
export const OWN_IMAGE = `C:\\Tools\\${OWN_CMD}`;

const RECORD_OWNER = { pid: OWNER.pid, created: 1 };

let records: string | undefined;

export function ownedRecords(pid: number, port: number, created = 1_000): string {
  if (!records) {
    records = mkdtempSync(join(tmpdir(), "emcp-owned-"));
    process.once("exit", () => rmSync(records!, { recursive: true, force: true }));
  }
  const root = mkdtempSync(join(records, "r-"));
  writeFileSync(pidInstanceFile(root, pid), JSON.stringify({ kind: "workbench", name: "workbench", pid, port, created, startedAt: 1, ownerPid: OWNER.pid, ownerStartedAt: OWNER.startedAt, ownerCreated: RECORD_OWNER.created, exe: OWN_CMD }));
  return root;
}

export function ownWorkbench(client: WorkbenchClient, pid?: number, cmd = OWN_CMD, created = 1_000): void {
  client.ownerProbe = {
    ...client.ownerProbe,
    platform: "win32",
    owner: RECORD_OWNER,
    proc: async (p) => (p === pid ? { pid: p, ppid: 0, cmd, created, exe: OWN_IMAGE } : undefined),
    listeners: async () => JSON.stringify([{ LocalAddress: "0.0.0.0", LocalPort: 80, OwningProcess: 4 }, ...(pid ? [{ LocalAddress: "0.0.0.0", LocalPort: client.port, OwningProcess: pid }] : [])]),
    connection: async (c) => (pid ? JSON.stringify({ LocalAddress: c.address, LocalPort: c.port, RemoteAddress: c.peerAddress, RemotePort: c.peerPort, OwningProcess: pid }) : ""),
    root: pid ? ownedRecords(pid, client.port, created) : join(tmpdir(), "emcp-no-records"),
  };
  client.preflightProbe = { ...client.preflightProbe, processes: async () => [], record: () => undefined, witnessed: () => false, alive: () => false };
}
