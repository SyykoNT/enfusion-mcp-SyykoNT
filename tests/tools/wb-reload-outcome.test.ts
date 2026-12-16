import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, Socket } from "node:net";
import { renameSync, writeFileSync, appendFileSync, readFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { WorkbenchClient, WorkbenchError, type WorkbenchCallOptions } from "../../src/workbench/client.js";
import { encodePascalString } from "../../src/workbench/protocol.js";
import { sendReload, type ReloadAnswer } from "../../src/tools/wb-reload.js";
import { listProcesses, probeProcess } from "../../src/utils/process.js";
import {
  CANT, FATAL, FOLDER, INTERLEAVED, MARK, OWNER_CREATED, PID, RUN, START1, START2, TOOK, apiError, harness, listening,
  type Harness, type HarnessOptions, type Reply,
  realTrouble,
} from "./reload-harness.js";

const FIXED = "It may not be the reload this call sent; it compiled scripts at least as new as those on disk when the request was made.";
const OTHER = "logs_2026-11-29_14-40-00";
const head = (r: Reply) => r.content[0].text.split("\n")[0];

interface Case {
  name: string;
  opts?: HarnessOptions;
  set?: (h: Harness) => void;
  heading: string | RegExp;
  ok?: boolean;
  sends?: number;
}

const finished = "**Reload started after this request: finished**";
const answer = (h: Harness, lines: string[], reply: () => void, ms = 1_000) => h.at(ms, () => (h.append(lines), reply()));

const CASES: Case[] = [
  { name: "2: a bare Ok to the marker", opts: { marker: "bare" }, heading: /^\*\*Reload not sent: the request marker got no usable answer: Workbench error: Ok status with no payload/, sends: 0 },
  { name: "2: a bare Ok with an empty payload to the marker", opts: { marker: "bare-empty" }, heading: /^\*\*Reload not sent: the request marker got no usable answer: Workbench error: Ok status with empty payload/, sends: 0 },
  { name: "2: a payload answer to the marker", opts: { marker: "payload" }, heading: "**Reload not sent: Workbench answered the request marker as if it were a real call**", sends: 0 },
  { name: "2: the marker was never written", opts: { marker: "refused" }, heading: /^\*\*Reload not sent: Workbench is not running on /, sends: 0 },
  { name: "2: the marker answer was lost and the log shows no crash", opts: { marker: "lost" }, heading: /^\*\*Reload not sent: the request marker got no usable answer: Connection error/, sends: 0 },
  { name: "2: ReloadScripts was never written", opts: { reloadNotSent: true }, heading: "**Reload not sent: Cannot connect**" },
  { name: "2a: a lost marker answer with a fatal record", opts: { marker: "lost" }, set: (h) => (h.state.onMarker = () => h.append([FATAL])), heading: `**Workbench crashed: "${FATAL}". ReloadScripts was not sent.**`, sends: 0 },
  { name: "2a: ReloadScripts not written and a fatal record logged after the search", opts: { reloadNotSent: true }, set: (h) => (h.state.processes = async () => (h.append([FATAL]), [])), heading: `**Workbench crashed: "${FATAL}". ReloadScripts was not sent.**` },
  { name: "3: a fatal record after the marker", set: (h) => answer(h, [START1, FATAL], () => {}), heading: `**Workbench crashed: "${FATAL}"**` },
  { name: "3: the took line then a fatal record in one read", set: (h) => answer(h, [...RUN, FATAL], () => h.ok()), heading: `**Workbench crashed: "${FATAL}"**` },
  { name: "4: the owner PID is gone", set: (h) => answer(h, RUN, () => ((h.state.probe = "absent"), h.ok())), heading: `**Workbench exited during the reload (PID ${PID})**` },
  { name: "4: the owner PID is gone and another process listens", set: (h) => answer(h, [], () => ((h.state.probe = "absent"), (h.state.listeners = listening(99)))), heading: `**Workbench exited during the reload (PID ${PID})**` },
  { name: "5: a finished run and a changed listener in one poll", set: (h) => answer(h, RUN, () => ((h.state.listeners = listening(99)), h.ok())), heading: "**Not confirmed: the Workbench on the port changed**" },
  { name: "5: another creation time on the same PID", set: (h) => answer(h, RUN, () => ((h.state.created += 5_000), h.ok())), heading: "**Not confirmed: the Workbench on the port changed**" },
  { name: "5: no listener with the PID alive", set: (h) => answer(h, [], () => (h.state.listeners = listening())), heading: "**Not confirmed: the Workbench on the port changed**" },
  { name: "5: the listener read failed with the PID alive", set: (h) => answer(h, RUN, () => ((h.state.listeners = ""), h.ok())), heading: "**Not confirmed: could not read the Workbench process**" },
  { name: "5: the process query failed", set: (h) => answer(h, RUN, () => ((h.state.probe = "error"), h.ok())), heading: "**Not confirmed: could not read the Workbench process**" },
  { name: "6: the marker is in no candidate", opts: { markerIn: [] }, heading: "**Not confirmed: the request marker was not found in one log; ReloadScripts was sent, its outcome could not be read**" },
  { name: "6: the marker is in two candidates", opts: { others: [OTHER], markerIn: [FOLDER, OTHER] }, heading: "**Not confirmed: the request marker was not found in one log; ReloadScripts was sent, its outcome could not be read**" },
  { name: "6: the file is replaced between the search and the reader", set: (h) => (h.state.processes = async () => { renameSync(h.logOf(FOLDER), `${h.logOf(FOLDER)}.old`); writeFileSync(h.logOf(FOLDER), "x".repeat(2000)); return []; }), heading: "**Not confirmed: log replaced or shortened**" },
  { name: "6: the log shrinks", set: (h) => h.at(1_000, () => (writeFileSync(h.logOf(FOLDER), ""), h.ok())), heading: "**Not confirmed: log replaced or shortened**" },
  { name: "6: another Workbench started in the folder's second", set: (h) => (h.state.processes = async () => [{ pid: PID, created: OWNER_CREATED }, { pid: 77, created: OWNER_CREATED + 700 }]), heading: "**Not confirmed: the log may be shared with Workbench PID 77 (started in the same second or the second before)**" },
  { name: "6: a peer's fatal record in a shared log is not the target's crash", set: (h) => ((h.state.processes = async () => [{ pid: 77, created: OWNER_CREATED }]), answer(h, [FATAL], () => {})), heading: "**Not confirmed: the log may be shared with Workbench PID 77 (started in the same second or the second before)**" },
  { name: "6: the process list query fails", set: (h) => (h.state.processes = () => listProcesses(["a.exe"], async () => { throw new Error("exit 1"); })), heading: "**Not confirmed: could not list the running Workbenches**" },
  { name: "6: a damaged line after the marker", set: (h) => answer(h, [START1, INTERLEAVED, TOOK], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6: a finished run and a damaged line in one poll", set: (h) => answer(h, [...RUN, "stray (F) text"], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6 (Y4): an invalid clock on a start is damaged evidence", set: (h) => answer(h, ["99:99:99.999 SCRIPT : Reloading game scripts"], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6 (Y5): an embedded one-letter channel is damage, not a fatal record", set: (h) => answer(h, [...RUN, "00:00:03.000 SCRIPT : interleaved 00:00:03.000 X (F): stopped"], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6 (Z1): a fatal record cut into a channel after a finished run", set: (h) => answer(h, [...RUN, "14:45:04.400 SCRIPT 14:45:04.401 ENGINE (F): Crashed"], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6 (Z1): a compile failure cut into a channel before the took", set: (h) => answer(h, [START1, START2, "14:45:04.400 SCRIPT 14:45:04.401 SCRIPT (E): Can't compile Game", TOOK], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6 (Z1): a later channel word starts with a digit", set: (h) => answer(h, [...RUN, "14:45:04.401 ENGINE 2D (F): Crashed"], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6: the took line then a damaged line", set: (h) => answer(h, [...RUN, "Reloading game scripts"], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "6: damage before the marker hides a start", opts: { before: ["14:45:00.000 junk Reloading game scripts"] }, set: (h) => answer(h, RUN, () => h.ok()), heading: "**Not confirmed: log state unknown at the request**" },
  { name: "7: a rejection", set: (h) => answer(h, [], () => h.fail(apiError("Workbench error: Undefined API func"))), heading: '**Not confirmed: Workbench answered "Workbench error: Undefined API func"**' },
  { name: "7: a finished run, then the answer rejected", set: (h) => (h.at(1_000, () => h.append(RUN)), h.at(3_000, () => h.fail(apiError("Workbench error: No such function")))), heading: '**Not confirmed: Workbench answered "Workbench error: No such function"**' },
  { name: "7: an error status that reads like the bare Ok", set: (h) => answer(h, RUN, () => h.fail(apiError("Workbench error: Ok status with empty payload"))), heading: /^\*\*Not confirmed: Workbench answered "Workbench error: Ok status with empty payload"/ },
  { name: "7: Compilation failed, then an ok run", set: (h) => answer(h, RUN, () => h.fail(apiError("Workbench error: Compilation failed"))), heading: '**Not confirmed: Workbench answered "Workbench error: Compilation failed"**' },
  { name: "7: Compilation failed, run A ok then run B failed", set: (h) => answer(h, [...RUN, START1, CANT, TOOK], () => h.fail(apiError("Workbench error: Compilation failed"))), heading: '**Not confirmed: Workbench answered "Workbench error: Compilation failed"**' },
  { name: "8: a failed run", set: (h) => answer(h, [START1, START2, CANT, TOOK], () => h.ok()), heading: "**Reload started after this request: compile failed**" },
  { name: "8: Compilation failed, the record arriving later", set: (h) => (h.at(1_000, () => h.fail(apiError("Workbench error: Compilation failed"))), h.at(20_000, () => h.append([START1, CANT, TOOK]))), heading: "**Reload started after this request: compile failed**" },
  { name: "9: a finished run after an Ok with an empty object", set: (h) => h.finishes(), heading: finished, ok: true },
  { name: "9: a finished run after a bare Ok", set: (h) => answer(h, RUN, () => h.fail(apiError("", "bare"))), heading: finished, ok: true },
  { name: "9: bare Ok, a start at 20 s", set: (h) => (h.at(1_000, () => h.fail(apiError("", "bare"))), h.at(20_000, () => h.append(RUN))), heading: finished, ok: true },
  { name: "9: a start at 40 s, the bare Ok at 45 s", set: (h) => (h.at(40_000, () => h.append([START1])), h.at(45_000, () => h.fail(apiError("", "bare"))), h.at(70_000, () => h.append([TOOK]))), heading: finished, ok: true },
  { name: "9: the connection drops and the run finishes at 250 s", set: (h) => (h.at(1_000, () => h.fail(new WorkbenchError("Connection error: read ECONNRESET", "PROTOCOL_ERROR"))), h.at(250_000, () => h.append(RUN))), heading: finished, ok: true },
  { name: "9: another run between the marker and our write, our answer then lost", set: (h) => { h.state.processes = async () => (h.append(RUN), []); h.at(1_000, () => h.fail(new WorkbenchError("reset", "PROTOCOL_ERROR"))); }, heading: finished, ok: true },
  { name: "9: a marker line split across two search reads", opts: { markerIn: [] }, set: (h) => {
    h.state.onMarker = () => appendFileSync(h.logOf(FOLDER), MARK(h.state.markerName).slice(0, 40));
    const sleep = h.client.reloadProbe.sleep;
    let first = true;
    h.client.reloadProbe.sleep = async (ms) => {
      if (first) appendFileSync(h.logOf(FOLDER), `${MARK(h.state.markerName).slice(40)}\r\n`);
      first = false;
      await sleep(ms);
    };
    h.finishes();
  }, heading: finished, ok: true },
  { name: "9: a run open at the marker, then run B", opts: { before: [START1] }, set: (h) => answer(h, [TOOK, ...RUN], () => h.ok()), heading: finished, ok: true },
  { name: "9: a failed run at the marker, then run B", opts: { before: [START1, CANT] }, set: (h) => answer(h, [TOOK, ...RUN], () => h.ok()), heading: finished, ok: true },
  { name: "9: another Workbench started two seconds before the folder's second is not shared", set: (h) => ((h.state.processes = async () => [{ pid: PID, created: OWNER_CREATED }, { pid: 77, created: new Date(2026, 10, 29, 14, 42, 12).getTime() + 999 }]), h.finishes()), heading: finished, ok: true },
  { name: "6 (X1): another Workbench started in the second before the folder's", set: (h) => ((h.state.processes = async () => [{ pid: PID, created: OWNER_CREATED }, { pid: 77, created: new Date(2026, 10, 29, 14, 42, 13).getTime() + 900 }]), h.finishes()), heading: "**Not confirmed: the log may be shared with Workbench PID 77 (started in the same second or the second before)**" },
  { name: "11 (X2): a failed run open at the marker, then its second start and took", opts: { before: [START1, CANT] }, set: (h) => answer(h, [START2, TOOK], () => h.ok()), heading: /^\*\*Not confirmed: no reload-start line/ },
  { name: "6 (X3): a took line without a number after a counting start", set: (h) => answer(h, [START1, "14:45:04.345  PROFILING    : Reloading game scripts took: .. ms"], () => h.ok()), heading: "**Not confirmed: damaged evidence line after the request marker**" },
  { name: "5 (X6): another creation time and an unread listener", set: (h) => answer(h, RUN, () => ((h.state.created += 5_000), (h.state.listeners = ""), h.ok())), heading: "**Not confirmed: could not read the Workbench process**" },
  { name: "6 (X9): the search sleep resumes past the budget, the marker then present", opts: { markerIn: [] }, set: (h) => {
    const sleep = h.client.reloadProbe.sleep;
    let first = true;
    h.client.reloadProbe.sleep = async (ms) => {
      if (first) h.append([MARK(h.state.markerName)]);
      await sleep(first ? 6_000 : ms);
      first = false;
    };
    h.finishes();
  }, heading: "**Not confirmed: the request marker was not found in one log; ReloadScripts was sent, its outcome could not be read**" },
  { name: "10: the run is still open at the deadline", set: (h) => answer(h, [START1], () => h.ok()), heading: "**Reload started after this request: not finished after 300 s**" },
  { name: "10a: no answer by the deadline", heading: "**Not confirmed: ReloadScripts answer still pending after 300 s**" },
  { name: "11: nothing after the marker", set: (h) => h.at(1_000, () => h.ok()), heading: "**Not confirmed: no reload-start line after this request within 300 s**" },
  { name: "11: nothing after a bare Ok waits 30 s more only", set: (h) => h.at(1_000, () => h.fail(apiError("", "bare"))), heading: "**Not confirmed: no reload-start line after this request within 31 s**" },
  { name: "11: a start logged after the deadline", set: (h) => (h.at(1_000, () => h.fail(apiError("", "bare"))), h.at(31_001, () => h.append(RUN))), heading: "**Not confirmed: no reload-start line after this request within 31 s**" },
  { name: "11: a double start split by the marker, no later reload", opts: { before: [START1] }, set: (h) => answer(h, [START2, TOOK], () => h.ok()), heading: /^\*\*Not confirmed: no reload-start line/ },
  { name: "11: a failed run open at the marker, its took after", opts: { before: [START1, CANT] }, set: (h) => answer(h, [TOOK], () => h.ok()), heading: /^\*\*Not confirmed: no reload-start line/ },
];

const make = (c: Case) => {
  const h = harness(c.opts);
  c.set?.(h);
  return h;
};
const headingIs = (r: Reply, heading: Case["heading"]) => (typeof heading === "string" ? expect(head(r)).toBe(heading) : expect(head(r)).toMatch(heading));

describe("wb_reload outcome table", () => {
  it.each(CASES)("$name", async (c) => {
    const h = make(c);
    const r = await h.reload("both");
    headingIs(r, c.heading);
    expect(r.isError).toBe(c.ok ? undefined : true);
    expect(h.count("ReloadScripts")).toBe(c.sends ?? 1);
    expect(h.count("EMCP_WB_Reload")).toBe(c.ok ? 1 : 0);
    if (!c.ok) expect(r.content[0].text).toContain("Plugins were not tried.");
  });

  it.each(CASES)("wb_play reload:true, $name", async (c) => {
    const h = make(c);
    const r = await h.play();
    if (/\((Y4|Y5|Z1)\)/.test(c.name)) headingIs(r, c.heading);
    if (c.name.includes("(Z1)")) expect(h.count("EMCP_WB_Reload")).toBe(0);
    expect(h.count("play")).toBe(c.ok ? 1 : 0);
    expect(r.isError).toBe(c.ok ? undefined : true);
    expect(r.content[0].text).toContain(c.ok ? "**Play Mode Started**" : "Play was not started.");
    expect(r.content[0].text).toMatch(c.ok ? /\*\*Reload started after this request: finished\*\*/ : /^\*\*/);
    expect(h.count("ReloadScripts")).toBe(c.sends ?? 1);
  });
});

describe("wb_reload target both after a finished reload", () => {
  it("sends the marker, ReloadScripts, then the plugins handler", async () => {
    const h = harness();
    h.finishes();
    const r = await h.reload("both");
    expect(h.sent).toEqual(["EMCP_WB_GetState", "marker", "ReloadScripts", "EMCP_WB_Reload"]);
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Plugin reload triggered**");
  });

  it("keeps the reload part when the plugins step throws", async () => {
    const h = harness();
    h.finishes();
    h.client.call = async () => {
      throw new WorkbenchError("Workbench error: handler missing", "API_ERROR");
    };
    const r = await h.reload("both");
    expect(r.isError).toBe(true);
    expect(head(r)).toBe(finished);
    expect(r.content[0].text).toContain("\n\nPlugin reload failed: Workbench error: handler missing");
    expect(r.content[0].text).not.toMatch(/Error reloading|Plugins were not tried/);
  });
});

describe("wb_reload reply text", () => {
  it("row 9 quotes the took line, pins the fixed sentence and ends with the last 10 lines after the marker", async () => {
    const h = harness();
    const noise = Array.from({ length: 12 }, (_, i) => `14:45:00.000 DEFAULT      : line ${i}`);
    answer(h, [...noise, ...RUN], () => h.ok());
    const text = (await h.reload()).content[0].text;
    expect(text).toContain(`"${TOOK}"`);
    expect(text).toContain(FIXED);
    expect(text).toContain("ReloadScripts was sent.");
    expect(text).toContain(`Last log lines:\n${[...noise.slice(5), ...RUN].join("\n")}`);
    expect(text).not.toContain("line 4\n");
    expect(h.sent.slice(0, 3)).toEqual(["EMCP_WB_GetState", "marker", "ReloadScripts"]);
  });

  it("row 8 quotes the failure record, rows 3 and 4 name the log folder, no log means none available", async () => {
    const failed = harness();
    answer(failed, [START1, CANT, TOOK], () => failed.ok());
    const failedText = (await failed.reload()).content[0].text;
    expect(failedText).toContain(`"${CANT}"`);
    expect(failedText).toContain("script_check lists the errors with file and line.");
    const crashed = harness();
    answer(crashed, [FATAL], () => {});
    expect((await crashed.reload()).content[0].text).toContain(FOLDER);
    const none = await harness({ markerIn: [] }).reload();
    expect(none.content[0].text).toContain("Last log lines: none available");
  });

  it("an unknown owner says so and still reaches row 9", async () => {
    const h = harness();
    h.state.listeners = listening(1, 2);
    h.state.mode = "no_world";
    h.finishes();
    const r = await h.reload();
    expect(head(r)).toBe(finished);
    expect(r.content[0].text).toContain("owner unknown, exit not checked");
  });

  it("row 11 adds the crash note and dialog report", async () => {
    const h = harness();
    h.client.troubleNote = async () => "NOTE-FROM-CLIENT";
    h.at(1_000, () => h.ok());
    expect((await h.reload()).content[0].text).toContain("NOTE-FROM-CLIENT");
  });

  it("row 11 carries the real report of the Workbench on the port, and probes no other", async () => {
    const h = harness();
    const probed = realTrouble(h.client);
    h.at(1_000, () => h.ok());
    expect((await h.reload()).content[0].text).toContain("OWN-DIALOG");
    expect(probed).toEqual([PID]);
  });
  it("the marker is a fresh 16 hex name and the log bytes are only read", async () => {
    const h = harness();
    h.finishes();
    await h.reload();
    expect(h.state.markerName).toMatch(/^EMCP_Mark_[0-9a-f]{16}$/);
    expect(readFileSync(h.logOf(FOLDER), "utf8")).toContain(TOOK);
  });

  it("the description states the outcomes, the marker line and the shared-log limit", () => {
    const h = harness();
    for (const d of [h.descriptions.wb_reload, h.descriptions.wb_play]) {
      expect(d).toContain("Reload started after this request");
      expect(d).toContain("'(E): Failed to call not existing Net API function'");
      expect(d).toContain("start Workbenches at least 1 s apart");
      expect(d).toContain("started in the same second as the log folder or the second before, the reply is 'Not confirmed' because the log may be shared, even if their logs differ");
    }
  });
});

describe("the marker that was never written", () => {
  it("is not searched for: no wait, no process list", async () => {
    const h = harness({ marker: "refused" });
    let listed = 0;
    h.state.processes = async () => (listed++, []);
    await h.reload();
    expect(h.state.clock).toBe(1_000);
    expect(listed).toBe(0);
  });
});

describe("the reload lock", () => {
  const LOCKED = "Reload refused: a reload sent by this MCP is still waiting for its outcome";

  it.each(["scripts", "plugins", "both"])("a second wb_reload target %s is row 1 and sends nothing", async (target) => {
    const h = harness();
    h.finishes();
    const first = h.reload();
    const second = await h.reload(target);
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toContain(LOCKED);
    await first;
    expect(h.count("marker")).toBe(1);
    expect(h.count("ReloadScripts")).toBe(1);
    expect(h.count("EMCP_WB_Reload")).toBe(0);
  });

  it("wb_play reload:true is refused while a reload waits, and the lock is free after", async () => {
    const h = harness();
    h.finishes();
    const first = h.reload();
    const play = await h.play();
    expect(play.content[0].text).toContain(`${LOCKED}\n\nPlay was not started.`);
    await first;
    expect(h.client.lockReload()).toBeTypeOf("function");
  });

  it("a reload started during the hand-off to Play is row 1", async () => {
    const h = harness();
    h.finishes();
    let second: Promise<Reply> | undefined;
    h.state.onWorldInfo = (n) => {
      if (n === 2) second = h.reload();
    };
    const r = await h.play();
    expect((await second!).content[0].text).toContain(LOCKED);
    expect(r.isError).toBeUndefined();
    expect(h.count("ReloadScripts")).toBe(1);
    expect(h.count("play")).toBe(1);
  });

  it("the lock is released when the reload throws", async () => {
    const h = harness();
    h.client.portOwnerInfo = async () => { throw new Error("boom"); };
    expect((await h.reload()).isError).toBe(true);
    await expect(h.play()).rejects.toThrow("boom");
    expect(h.client.lockReload()).toBeTypeOf("function");
  });
});

describe("wb_play reload:true", () => {
  it("not in edit mode: no marker, no reload, no play", async () => {
    const h = harness();
    h.state.mode = "game";
    const r = await h.play();
    expect(r.isError).toBe(true);
    expect(h.sent).toEqual(["EMCP_WB_GetState"]);
  });

  it("an unnamed world: no marker, no reload, no play", async () => {
    const h = harness();
    h.state.world = { worldPath: "" };
    const r = await h.play();
    expect(r.content[0].text).toContain("No world file");
    expect(h.count("marker")).toBe(0);
    expect(h.count("play")).toBe(0);
  });

  it("plays after row 9 and the reply carries the reload outcome", async () => {
    const h = harness();
    h.finishes();
    const r = await h.play();
    expect(r.isError).toBeUndefined();
    expect(r.content[0].text).toContain("**Play Mode Started**");
    expect(r.content[0].text).toContain(finished);
    expect(h.sent.slice(-3)).toEqual(["worldInfo", "play", "EMCP_WB_GetState"]);
  });

  it("a world switch during the wait means no Play", async () => {
    const h = harness();
    h.finishes().at(1_000, () => (h.state.world = { ...h.state.world, worldPath: "$Test:Worlds/Other.ent" }));
    const r = await h.play();
    expect(r.content[0].text).toContain("Play was not started: the open world is not the one checked before the reload.");
    expect(h.count("play")).toBe(0);
  });

  it("an owner replaced after the reload by a process with the same world means no Play", async () => {
    const h = harness();
    h.finishes();
    h.state.onWorldInfo = (n) => {
      if (n === 2) h.state.created += 60_000;
    };
    const r = await h.play();
    expect(r.content[0].text).toContain('Play was not started: the Workbench process check gave "changed".');
    expect(h.count("play")).toBe(0);
  });

  it("play mode entered during the wait means no Play", async () => {
    const h = harness();
    h.finishes().at(1_000, () => (h.state.mode = "game"));
    const r = await h.play();
    expect(r.content[0].text).toContain("Play was not started: ");
    expect(h.count("play")).toBe(0);
  });

  it("an unknown owner with a world open neither reloads nor plays", async () => {
    const h = harness();
    h.state.listeners = listening(1, 2);
    h.finishes();
    const r = await h.play();
    expect(r.content[0].text).toContain("no watcher on this Workbench can answer it");
    expect(r.content[0].text).toContain("Play was not started");
    expect(h.count("ReloadScripts")).toBe(0);
    expect(h.count("play")).toBe(0);
  });

  it("reload:false sends one marker for the stale-script check and no reload", async () => {
    const h = harness();
    const r = await h.play(false);
    expect(r.isError).toBeUndefined();
    expect(h.sent).toEqual(["EMCP_WB_GetState", "worldInfo", "marker", "EMCP_WB_GetState", "worldInfo", "play", "EMCP_WB_GetState"]);
  });
});

describe("ReloadScripts answer classes through rawCall", () => {
  const ok = (payload?: string) => Buffer.concat([encodePascalString("Ok"), ...(payload === undefined ? [] : [encodePascalString(payload)])]);

  async function classOf(onData: (s: Socket) => void, timeout = 5_000): Promise<{ answer: ReloadAnswer; written: boolean }> {
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => {});
      socket.on("data", () => {});
      socket.on("end", () => onData(socket));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const client = new WorkbenchClient("127.0.0.1", (server.address() as { port: number }).port);
    let written = false;
    const short = { rawCall: <T>(f: string, p?: Record<string, unknown>, o?: WorkbenchCallOptions) => client.rawCall<T>(f, p, { ...o, timeout }) };
    try {
      return { answer: await sendReload(short, () => (written = true)), written };
    } finally {
      server.close();
    }
  }

  it.each([
    ["an empty payload", ok(""), { cls: "ok", bare: true }],
    ["no payload", ok(), { cls: "ok", bare: true }],
    ["the {} reply of 1.9.0.42", Buffer.from("020000004f6b020000007b7d", "hex"), { cls: "ok", bare: false }],
    ["Compilation failed", encodePascalString("Compilation failed"), { cls: "compileFailedAnswer" }],
    ["another error status", encodePascalString("Undefined API func"), { cls: "rejected" }],
    ["an error status reading like the bare Ok", encodePascalString("Ok status with empty payload"), { cls: "rejected" }],
    ["a malformed payload quoting the bare Ok", ok("Workbench error: Ok status with empty payload"), { cls: "lost" }],
    ["a short reply", Buffer.from([9, 0]), { cls: "lost" }],
    ["a close without data", Buffer.alloc(0), { cls: "lost" }],
  ])("%s", async (_n, reply, expected) => {
    const r = await classOf((s) => s.end(reply));
    expect(r.answer).toMatchObject(expected);
    expect(r.written).toBe(true);
  });

  it("a reset after the write is lost", async () => {
    expect((await classOf((s) => s.resetAndDestroy())).answer.cls).toBe("lost");
  });

  it("no answer in time after the write is lost", async () => {
    expect((await classOf(() => {}, 200)).answer.cls).toBe("lost");
  });

  it("a refused connection is notSent and onSend never runs", async () => {
    const client = new WorkbenchClient("127.0.0.1", 1);
    let written = false;
    expect((await sendReload(client, () => (written = true))).cls).toBe("notSent");
    expect(written).toBe(false);
  });

  it("a timeout before the write is notSent", async () => {
    const connect = vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket) { return this; });
    const client = new WorkbenchClient("127.0.0.1", 5775);
    const short = { rawCall: <T>(f: string, p?: Record<string, unknown>, o?: WorkbenchCallOptions) => client.rawCall<T>(f, p, { ...o, timeout: 100 }) };
    try {
      const onSend = vi.fn();
      expect((await sendReload(short, onSend)).cls).toBe("notSent");
      expect(connect).toHaveBeenCalledOnce();
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      connect.mockRestore();
    }
  });
});

describe("process reads", () => {
  const rows = (...r: [number, number][]) => async () => JSON.stringify(r.map(([ProcessId, Created]) => ({ ProcessId, Created })));

  it("lists PID and creation time, and an empty list only from an answered query", async () => {
    await expect(listProcesses(["a.exe"], rows([7, 1000], [8, 2000]))).resolves.toEqual([{ pid: 7, created: 1000 }, { pid: 8, created: 2000 }]);
    await expect(listProcesses(["a.exe"], rows())).resolves.toEqual([]);
  });

  it.each([
    ["a failed query", async () => { throw new Error("exit 1"); }],
    ["empty output", async () => ""],
    ["other output", async () => "Get-CimInstance : Access denied"],
    ["cut JSON", async () => '[{"ProcessId":7'],
    ["a row without a creation time", async () => '[{"ProcessId":7,"Created":null}]'],
  ])("%s is an error, never an empty list", async (_n, run) => {
    await expect(listProcesses(["a.exe"], run)).rejects.toThrow();
    await expect(probeProcess(7, run)).resolves.toEqual({ state: "error" });
  });

  it("probes one PID as alive or absent", async () => {
    await expect(probeProcess(7, rows([7, 5]))).resolves.toEqual({ state: "alive", created: 5 });
    await expect(probeProcess(7, rows())).resolves.toEqual({ state: "absent" });
  });

  it("a non-zero exit with empty output reaches row 5, not row 4", async () => {
    const h = harness();
    h.client.reloadProbe.proc = (pid) => probeProcess(pid, async () => { throw Object.assign(new Error("exit 1"), { code: 1, stdout: "" }); });
    h.finishes();
    expect(head(await h.reload())).toBe("**Not confirmed: could not read the Workbench process**");
  });
});

async function shortReads(h: Harness, bytes: number | (() => number), afterRead?: (position: number) => Promise<void>) {
  const fh = await open(h.logOf(FOLDER), "r");
  const proto = Object.getPrototypeOf(fh) as FileHandle;
  await fh.close();
  const read = proto.read as (...a: unknown[]) => Promise<unknown>;
  vi.spyOn(proto, "read").mockImplementation(function (this: FileHandle, buf: unknown, off: unknown, len: unknown, pos: unknown) {
    const result = read.call(this, buf, off, Math.min(len as number, typeof bytes === "number" ? bytes : bytes()), pos);
    return afterRead ? result.then(async (r) => {
      await afterRead(pos as number);
      return r;
    }) : result;
  } as never);
}

describe("rewrite deadline regressions", () => {
  it("Y2: a marker read reaching 5,001 ms is not accepted, and ReloadScripts is written once", async () => {
    const h = harness().finishes();
    await shortReads(h, Infinity, async () => {
      if (h.state.tw === undefined) h.state.clock += 5_001;
    });
    expect(head(await h.reload("both"))).toMatch(/^\*\*Not confirmed: the request marker was not found in one log/);
    expect(h.count("ReloadScripts")).toBe(1);
    expect(h.count("EMCP_WB_Reload")).toBe(0);
  });

  it.each(["reload", "play"] as const)("Y3: Ok after the deadline does not release a held run (%s)", async (tool) => {
    const h = harness();
    let boundary = Infinity;
    h.state.processes = async () => {
      h.append(RUN);
      boundary = readFileSync(h.logOf(FOLDER)).length;
      h.append([FATAL]);
      return [];
    };
    await shortReads(h, () => boundary, async (position) => {
      if (h.state.tw === undefined) return;
      h.state.clock = h.state.tw + 300_000;
      if (position < boundary) return;
      h.state.clock++;
      h.ok();
      await new Promise((r) => setImmediate(r));
    });
    const r = await (tool === "reload" ? h.reload("both") : h.play());
    expect(head(r)).toBe("**Not confirmed: ReloadScripts answer still pending after 300 s**");
    expect(r.isError).toBe(true);
    expect(h.count("EMCP_WB_Reload")).toBe(0);
    expect(h.count("play")).toBe(0);
  });
});

describe("fix round 1", () => {
  afterEach(() => vi.restoreAllMocks());
  const text = (r: Reply) => r.content[0].text;

  it("X2: the run after the failed run's took counts", async () => {
    const h = harness({ before: [START1, CANT] });
    const tookB = TOOK.replace("2506", "9999");
    answer(h, [START2, TOOK, START1, tookB], () => h.ok());
    const r = await h.reload();
    expect(head(r)).toBe(finished);
    expect(text(r)).toContain(`"${tookB}"`);
  });

  it.each(["reload", "play"] as const)("X4: an answer arriving inside a drain does not discard that poll's unreadable owner (%s)", async (via) => {
    const h = harness();
    let first = true;
    h.client.reloadProbe.proc = async () => {
      if (!first) return { state: "alive", created: h.state.created };
      first = false;
      h.append(RUN);
      h.ok();
      return { state: "error" };
    };
    const r = via === "play" ? await h.play() : await h.reload("both");
    expect(head(r)).toBe("**Not confirmed: could not read the Workbench process**");
    expect(h.count("EMCP_WB_Reload")).toBe(0);
    expect(h.count("play")).toBe(0);
  });

  it("X5: an oversize partial line, then its newline and a fatal record in a later chunk of the same poll", async () => {
    const h = harness();
    await shortReads(h, 512 * 1024);
    answer(h, ["x".repeat(1_700_000), FATAL], () => h.ok());
    expect(head(await h.reload())).toBe(`**Workbench crashed: "${FATAL}"**`);
  });

  it("X7: the marked log's handle cannot be read: ReloadScripts is still sent once, then row 6", async () => {
    const h = harness();
    const fh = await open(h.logOf(FOLDER), "r");
    const proto = Object.getPrototypeOf(fh) as FileHandle;
    await fh.close();
    const real = proto.stat as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(proto, "stat").mockImplementation(function (this: FileHandle, o?: { bigint?: boolean }) {
      return o?.bigint ? Promise.reject(new Error("EIO")) : real.call(this);
    } as never);
    h.at(1_000, () => h.ok());
    const r = await h.reload();
    expect(head(r)).toBe("**Not confirmed: the marked log could not be read; ReloadScripts was sent, its outcome could not be read**");
    expect(h.count("ReloadScripts")).toBe(1);
  });

  it("X8: a replacement first seen after the deadline does not count", async () => {
    const h = harness();
    h.client.reloadProbe.proc = async () => {
      if (h.state.tw !== undefined && h.state.clock - h.state.tw >= 31_000) {
        h.state.clock += 5_000;
        writeFileSync(h.logOf(FOLDER), "");
      }
      return { state: "alive", created: h.state.created };
    };
    h.at(1_000, () => h.fail(apiError("", "bare")));
    expect(head(await h.reload())).toBe("**Not confirmed: no reload-start line after this request within 31 s**");
  });

  it("X10: a fatal record in a later chunk with a rejection is row 3", async () => {
    const h = harness();
    await shortReads(h, 64);
    answer(h, [...RUN, FATAL], () => h.fail(apiError("Workbench error: No such function")));
    expect(head(await h.reload())).toBe(`**Workbench crashed: "${FATAL}"**`);
  });

  it.each([
    ["Ok", "reload", finished],
    ["Ok", "play", finished],
    ["rejection", "reload", '**Not confirmed: Workbench answered "Workbench error: nope"**'],
    ["rejection", "play", '**Not confirmed: Workbench answered "Workbench error: nope"**'],
  ] as const)("X10: a finished run held while the answer is pending sends nothing before the %s (%s)", async (reply, via, heading) => {
    const h = harness();
    let before: number | undefined;
    h.at(1_000, () => h.append(RUN)).at(20_000, () => {
      before = h.count("EMCP_WB_Reload") + h.count("play");
      if (reply === "Ok") h.ok();
      else h.fail(apiError("Workbench error: nope"));
    });
    const r = via === "play" ? await h.play() : await h.reload("both");
    expect(before).toBe(0);
    expect(text(r)).toContain(heading);
    expect(h.count(via === "play" ? "play" : "EMCP_WB_Reload")).toBe(reply === "Ok" ? 1 : 0);
  });

  const footer = `Last log lines:\n${RUN.join("\n")}`;

  it.each([
    ["wb_reload row 9 with plugins", (h: Harness) => h.reload("both"), "Plugin reload triggered"],
    ["wb_play row 9", (h: Harness) => h.play(), "Play Mode Started"],
  ] as const)("X11: %s ends with the last log lines", async (_n, call, part) => {
    const h = harness();
    h.finishes();
    const t = text(await call(h));
    expect(t).toContain(part);
    expect(t).toContain("Workbench: ");
    expect(t.endsWith(footer)).toBe(true);
  });

  it("X11: refusals end with the footer, after the not-tried and not-started lines", async () => {
    for (const via of ["reload", "play"] as const) {
      const h = harness();
      answer(h, RUN, () => h.fail(apiError("Workbench error: nope")));
      const t = text(via === "play" ? await h.play() : await h.reload("both"));
      expect(t).toContain(via === "play" ? "Play was not started." : "Plugins were not tried.");
      expect(t.endsWith(footer)).toBe(true);
    }
    const h = harness();
    h.finishes().at(1_000, () => (h.state.mode = "game"));
    const t = text(await h.play());
    expect(t).toContain("Play was not started: ");
    expect(t.endsWith(footer)).toBe(true);
  });

  it.each(["reload", "play"] as const)("X11: a row 4 reply does not say connected (%s)", async (via) => {
    const h = harness();
    answer(h, [], () => (h.state.probe = "absent"));
    const t = text(via === "play" ? await h.play() : await h.reload());
    expect(t).toContain("Workbench exited during the reload");
    expect(t).toContain("Workbench: disconnected");
    expect(t.endsWith("Last log lines: none available")).toBe(true);
  });
});

describe("a dialog during the reload", () => {
  const dialogError = (maybeSent: boolean) => Object.assign(
    new WorkbenchError('a dialog blocks Workbench: "Reload world" buttons: Yes, No', "TIMEOUT", [{ pid: 1, dialogs: [{ hwnd: 1, cls: "Qt", text: "Reload world" } as never] }]), { maybeSent });

  it("never counts as a finished reload, and the reply names it", async () => {
    const h = harness();
    answer(h, [START1, TOOK], () => h.fail(dialogError(true)));
    const r = await h.reload();
    expect(r.isError).toBe(true);
    expect(head(r)).toContain("a dialog blocked Workbench");
    expect(r.content[0].text).toContain('"Reload world" buttons: Yes, No');
    expect(r.content[0].text).not.toContain("300 s");
  });

  it("names a dialog that opens after the reload answered and before its log lines", async () => {
    const h = harness();
    answer(h, [START1], () => h.ok());
    h.client.blockingDialog = async () => (h.count("ReloadScripts") ? { text: '"Reload world" buttons: Yes, No', dialogs: [] } : undefined);
    const r = await h.reload();
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('"Reload world" buttons: Yes, No');
  });

  it("a send that may have gone out before the dialog is not called unsent", async () => {
    const send = (maybeSent: boolean) => sendReload({ rawCall: async () => { throw dialogError(maybeSent); } } as never, () => undefined);
    expect(await send(true)).toMatchObject({ cls: "deliveryUnknown" });
    expect(await send(false)).toMatchObject({ cls: "notSent" });
  });
});
