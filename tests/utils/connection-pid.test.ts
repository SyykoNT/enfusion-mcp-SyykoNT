import { describe, expect, it, vi } from "vitest";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { connectionPid, type ServedConnection } from "../../src/utils/instances.js";

const query = vi.hoisted(() => ({ timesOut: undefined as string | undefined }));
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: ((...a: unknown[]) => {
      if (query.timesOut === undefined) return (real.execFile as (...x: unknown[]) => unknown)(...a);
      (a[a.length - 1] as (e: Error, out: string) => void)(Object.assign(new Error("timed out"), { killed: true }), query.timesOut);
    }) as typeof real.execFile,
  };
});

const ends: ServedConnection = { address: "127.0.0.1", port: 5775, peerAddress: "127.0.0.1", peerPort: 50_000 };
const row = (over: Record<string, unknown> = {}) => ({ LocalAddress: "127.0.0.1", LocalPort: 5775, RemoteAddress: "127.0.0.1", RemotePort: 50_000, OwningProcess: 70, ...over });
const read = (data: unknown) => connectionPid(ends, async () => (typeof data === "string" ? data : JSON.stringify(data)));
const failed = "who serves this connection could not be read";

describe("connectionPid names one PID for exactly this connection, or none", () => {
  it.each<[string, unknown]>([
    ["one row", row()],
    ["an IPv4 address in its IPv6 form", row({ LocalAddress: "::ffff:127.0.0.1", RemoteAddress: "::FFFF:127.0.0.1" })],
    ["beside rows of other connections", [row({ RemotePort: 50_001, OwningProcess: 71 }), row(), row({ RemoteAddress: "192.0.2.7", OwningProcess: 72 })]],
  ])("%s", async (_n, data) => {
    expect(await read(data)).toBe(70);
  });

  it.each<[string, unknown]>([
    ["a failed read", ""],
    ["null", "null"],
    ["another local port", row({ LocalPort: 5776 })],
    ["another remote port", row({ RemotePort: 50_001 })],
    ["another local address", row({ LocalAddress: "::1" })],
    ["another remote address", row({ RemoteAddress: "192.0.2.7" })],
    ["two PIDs", [row(), row({ OwningProcess: 71 })]],
    ["no PID", row({ OwningProcess: 0 })],
  ])("%s", async (_n, data) => {
    expect(await read(data)).toBe(failed);
  });

  const other = (over: Record<string, unknown>) => row({ OwningProcess: 71, ...over });
  it.each<[string, ServedConnection, unknown]>([
    ["the one exact row", ends, [row()]],
    ["an IPv6 row for an IPv6 connection", { ...ends, address: "::1", peerAddress: "::1" }, [row({ LocalAddress: "::1", RemoteAddress: "::1" }), other({})]],
    ["an IPv4 row, beside an IPv6 row of the same ports", ends, [row(), other({ LocalAddress: "::1", RemoteAddress: "::1" })]],
    ["an IPv4 connection seen in its IPv6 form", { ...ends, address: "::ffff:127.0.0.1", peerAddress: "::ffff:127.0.0.1" }, row()],
    ["beside an unreadable row that another port proves foreign", ends, [row(), other({ LocalPort: 5776, RemoteAddress: null, OwningProcess: null }), other({ RemotePort: 50_001, LocalPort: null })]],
  ])("I6 %s", async (_n, c, data) => {
    expect(await connectionPid(c, async () => JSON.stringify(data))).toBe(70);
  });

  const bad: [string, unknown][] = [
    ...["LocalAddress", "RemoteAddress"].flatMap((k) =>
      [undefined, null, 7, ["127.0.0.1"], "", "localhost", "127.0.0.1:5775", "fe80::1%12"].map((v): [string, unknown] => [`${k} ${JSON.stringify(v)}`, other({ [k]: v })])
    ),
    ...["LocalPort", "RemotePort"].flatMap((k) =>
      [undefined, null, "5775", [5775], 0, 65_536].map((v): [string, unknown] => [`${k} ${JSON.stringify(v)}`, other({ [k]: v })])
    ),
    ...[undefined, null, "71", [71], 0, -1, 1.5].map((v): [string, unknown] => [`OwningProcess ${JSON.stringify(v)}`, other({ OwningProcess: v })]),
    ["an unreadable PID beside another address", other({ RemoteAddress: "192.0.2.7", OwningProcess: null })],
    ["a null row", null],
    ["an empty row", {}],
    ["a second exact row", other({})],
    ["the same row twice", row()],
    ["a second row spelled in full", other({ LocalAddress: "::ffff:7f00:1" })],
  ];
  it.each(bad)("I7 beside the exact row, %s: refused", async (_n, second) => {
    expect(await read([row(), second])).toBe(failed);
    expect(await read([second, row()])).toBe(failed);
  });

  it.each(["LocalPort", "RemotePort"])("I7 a row whose %s cannot be read, with the other port ours: refused", async (k) => {
    for (const v of [undefined, null, "5775"]) {
      expect(await read([row(), other({ [k]: v, RemoteAddress: "192.0.2.7" })])).toBe(failed);
      expect(await read(row({ [k]: v }))).toBe(failed);
    }
  });

  it("I7 no row: refused", async () => {
    expect(await read([])).toBe(failed);
  });

  it("I7 a connection address that is not a plain IP: refused", async () => {
    expect(await connectionPid({ ...ends, address: undefined as unknown as string }, async () => JSON.stringify(row()))).toBe(failed);
    expect(await connectionPid({ ...ends, peerAddress: "localhost" }, async () => JSON.stringify(row()))).toBe(failed);
  });

  it("I8 a read that throws: refused", async () => {
    expect(await connectionPid(ends, async () => { throw new Error("boom"); })).toBe(failed);
  });

  it("I8 a query that times out after part of an answer: refused", async () => {
    query.timesOut = JSON.stringify(row());
    try {
      expect(await connectionPid(ends)).toBe(failed);
    } finally {
      query.timesOut = undefined;
    }
  });

  it("a port that is not one is never read", async () => {
    let reads = 0;
    expect(await connectionPid({ ...ends, peerPort: NaN }, async () => (reads++, JSON.stringify(row())))).toBe(failed);
    expect(reads).toBe(0);
  });

  it.runIf(process.platform === "win32").each<[string, string]>([
    ["127.0.0.1", "127.0.0.1"],
    ["0.0.0.0", "127.0.0.1"],
    ["::", "127.0.0.1"],
    ["::1", "::1"],
  ])("a real listener on %s reached at %s: the serving PID is this process", async (listen, host) => {
    const accepted: Socket[] = [];
    const server = createServer((s) => accepted.push(s));
    await new Promise<void>((done) => server.listen(0, listen, done));
    const client = connect((server.address() as AddressInfo).port, host);
    try {
      await new Promise((done) => client.once("connect", done));
      const t = Date.now();
      const pid = await connectionPid({ address: client.remoteAddress!, port: client.remotePort!, peerAddress: client.localAddress!, peerPort: client.localPort! });
      process.stdout.write(`connectionPid ${listen} <- ${host}: ${Date.now() - t} ms\n`);
      expect(pid).toBe(process.pid);
    } finally {
      client.destroy();
      accepted.forEach((s) => s.destroy());
      server.close();
    }
  }, 30_000);
});
