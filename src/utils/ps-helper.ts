import { spawn } from "node:child_process";

export const encoded = (script: string) => ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];

export function helper(script: string) {
  const child = spawn("powershell", encoded(script), { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  let ended = false;
  let buffer = "";
  const lines: string[] = [];
  let wake: () => void = () => {};
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (d: string) => {
    buffer += d;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop()!;
    lines.push(...parts);
    wake();
  });
  const over = () => {
    ended = true;
    wake();
  };
  child.on("close", over);
  child.on("error", over);
  child.stdin!.on("error", () => {});
  return {
    alive: () => !ended && child.exitCode === null && child.signalCode === null,
    ended: () => ended,
    async next(deadline: number): Promise<string | undefined> {
      while (!lines.length && !ended && Date.now() < deadline) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await new Promise<void>((done) => {
          wake = done;
          timer = setTimeout(done, deadline - Date.now());
        });
        clearTimeout(timer);
      }
      return lines.shift();
    },
    send: (data: object): Promise<boolean> =>
      new Promise((done) => child.stdin!.write(`${Buffer.from(JSON.stringify(data), "utf-8").toString("base64")}\n`, (e) => done(!e))),
    close: () => void child.stdin!.end(),
    kill: () => void child.kill(),
  };
}
