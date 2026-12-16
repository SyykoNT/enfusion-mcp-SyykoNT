import { createConnection } from "node:net";
import { connectionPid, createdOf } from "../../src/utils/instances.js";
import type { closeSocket } from "../../src/utils/workbench-proc.js";
import type { WorkbenchClient } from "../../src/workbench/client.js";

export function fakeRunHolder(client: WorkbenchClient): WorkbenchClient["holdRun"] {
  return async (run) => ({
    release: () => {},
    async check(socket) {
      if (!client.ownerProbe.connection) throw new Error("test socket owner not configured");
      const served = await connectionPid(
        { address: socket.remoteAddress!, port: socket.remotePort!, peerAddress: socket.localAddress!, peerPort: socket.localPort! },
        client.ownerProbe.connection,
      );
      if (typeof served === "string") return served;
      if (served !== run.pid) return `PID ${served} serves this connection, not PID ${run.pid}`;
      return createdOf(await client.ownerProbe.proc(run.pid), run.pid) === run.created ? undefined : `PID ${run.pid} is not the same process as before`;
    },
  });
}

export const loopbackSocket: typeof closeSocket = (port, request, ms, _limit, verify, authorize, _script, opts) =>
  new Promise((done) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let written = false;
    const reply: Buffer[] = [];
    const finish = (r: Awaited<ReturnType<typeof closeSocket>>) => {
      clearTimeout(timer);
      done(r);
      socket.destroy();
    };
    const refusedEarly = () => finish({ kind: "refused", why: "bytes or EOF arrived before the request was written" });
    let timer = setTimeout(() => finish({ kind: "refused", why: "test check deadline" }), opts?.checkUntil ? opts.checkUntil - Date.now() : ms);
    socket.once("connect", async () => {
      try {
        const why = await verify(socket) ?? authorize();
        if (socket.destroyed) return;
        if (why) return finish({ kind: "refused", why });
        written = true;
        socket.end(request);
        opts?.onSent?.();
        clearTimeout(timer);
        timer = setTimeout(() => finish({ kind: "lost", why: "test reply deadline", timeout: true }), ms);
      } catch (e) {
        finish({ kind: "refused", why: String(e) });
      }
    });
    socket.on("data", (b) => written ? reply.push(b) : refusedEarly());
    socket.once("end", () => written ? finish({ kind: "reply", bytes: Buffer.concat(reply) }) : refusedEarly());
    socket.once("error", (e) => finish({ kind: written ? "lost" : "refused", why: e.message }));
  });
