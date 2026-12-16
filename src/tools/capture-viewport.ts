import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MCP_HOME, type Config } from "../config.js";
import { decodeBmp } from "../utils/bmp.js";
import { LinkRefused, createIn, holdBelow, removeIn, type Held } from "../utils/held-files.js";
import { workbenchOwnership } from "../utils/instances.js";
import { decodePng, downscale, encodePng, singleColour, type Image } from "../utils/png.js";
import { laneActingRefusal } from "../utils/lane-acting.js";
import { sleep } from "../utils/process.js";
import { LOCAL_HOSTS } from "../watchdog/auto-attach.js";
import { WorkbenchError, namesDialog, type WorkbenchClient } from "../workbench/client.js";

export interface ViewportDeps {
  ownership: (port: number) => Promise<{ state: "owned" | "foreign" | "none" }>;
  home: string;
  now: () => Date;
  suffix: () => string;
  clock: () => number;
  sleep: (ms: number) => Promise<unknown>;
  timeoutMs: number;
  pollMs: number;
  maxBase64: number;
}

const DEPS: ViewportDeps = {
  ownership: workbenchOwnership,
  home: MCP_HOME,
  now: () => new Date(),
  suffix: () => randomBytes(16).toString("hex"),
  clock: Date.now,
  sleep,
  timeoutMs: 10_000,
  pollMs: 200,
  maxBase64: 16_000_000,
};

const CALL_TIMEOUT_MS = 45_000;
const BIRTH_SLACK_MS = 50;
const MAX_FILE_BYTES = 64n * 1024n * 1024n + 64n * 1024n;

const text = (t: string) => ({ type: "text" as const, text: t });
const refuse = (why: string) => ({ content: [text(why)], isError: true });
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function entry(path: string): BigIntStats | undefined {
  try {
    return lstatSync(path, { bigint: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.birthtimeNs === b.birthtimeNs;

function readSame(file: string, checked: BigIntStats): { bytes: Buffer; stat: BigIntStats } | undefined {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!sameFile(stat, checked)) return undefined;
    const bytes = Buffer.alloc(Number(checked.size));
    for (let at = 0; at < bytes.length; ) {
      const n = readSync(fd, bytes, at, bytes.length - at, at);
      if (!n) return undefined;
      at += n;
    }
    return { bytes, stat };
  } finally {
    closeSync(fd);
  }
}

async function publish(held: Held, dir: string, name: string, extension: string, bytes: Buffer): Promise<string> {
  for (let n = 1; n <= 9; n++) {
    const file = join(dir, `${name}${n > 1 ? `-${n}` : ""}.${extension}`);
    if (entry(file)) continue;
    if (await createIn(held, dir, basename(file), bytes)) return file;
  }
  throw new Error(`${name}.${extension} and its numbered copies already exist`);
}

async function removeSame(held: Held, file: string, read: BigIntStats): Promise<string | undefined> {
  const other = "it is no longer the file that was read";
  try {
    return (await removeIn(held, dirname(file), basename(file), undefined, { ino: String(read.ino) })) === "removed" ? undefined : other;
  } catch (e) {
    return message(e);
  }
}
function decode(bytes: Buffer): { format: "PNG" | "BMP"; image: Image } {
  if (bytes.subarray(0, 4).toString("hex") === "89504e47") return { format: "PNG", image: decodePng(bytes) };
  if (bytes.subarray(0, 2).toString("latin1") === "BM") return { format: "BMP", image: decodeBmp(bytes) };
  throw new Error("neither a PNG nor a BMP file");
}

async function newFile(candidates: string[], start: number, d: ViewportDeps, blocked: () => Promise<{ text: string } | undefined>) {
  const sizes = new Map<string, bigint>();
  const failed = new Map<string, string>();
  const seen = new Map<string, string>();
  const deadline = performance.now() + d.timeoutMs;
  let nextDialogs = performance.now() + 1000;
  for (;;) {
    for (const file of candidates) {
      const last = sizes.get(file);
      sizes.delete(file);
      try {
        const stat = entry(file);
        if (!stat) continue;
        if (!stat.isFile()) seen.set(file, "not a regular file");
        else if (Number(stat.birthtimeNs) / 1e6 < start - BIRTH_SLACK_MS) seen.set(file, "created before this call started");
        else if (!stat.size) seen.set(file, "empty");
        else if (stat.size > MAX_FILE_BYTES) return `refused: ${file} is ${stat.size} bytes, over the 67,174,400 byte limit`;
        else {
          sizes.set(file, stat.size);
          const version = `${stat.size}:${stat.mtimeNs}`;
          if (last !== stat.size) seen.set(file, "its size was still changing");
          else if (failed.get(file) !== version) {
            const read = readSame(file, stat);
            if (!read) seen.set(file, "changed while it was opened or read");
            else {
              try {
                return { file, ...read, ...decode(read.bytes) };
              } catch (e) {
                failed.set(file, version);
                throw e;
              }
            }
          }
        }
      } catch (e) {
        seen.set(file, message(e));
      }
    }
    if (performance.now() >= deadline) {
      return [`refused: no new screenshot file appeared within ${d.timeoutMs / 1000} s`, ...[...seen].map(([file, why]) => `- ${file}: ${why}`)].join("\n");
    }
    if (performance.now() >= nextDialogs) {
      const held = await blocked();
      if (held) return `refused: no new screenshot file appeared; a dialog blocks Workbench.\n${held.text}`;
      nextDialogs = performance.now() + 1000;
    }
    await d.sleep(d.pollMs);
  }
}
export function registerCaptureViewport(
  server: McpServer,
  config: Pick<Config, "workbenchHost" | "lane">,
  client: Pick<WorkbenchClient, "call" | "port" | "blockingDialog">,
  overrides: Partial<ViewportDeps> = {}
): void {
  const d = { ...DEPS, ...overrides };

  server.registerTool(
    "capture_viewport",
    {
      description:
        "Screenshot of the World Editor viewport during Play, taken by the engine (System.MakeScreenshot), returned as a PNG " +
        "and kept under the MCP data folder's captures folder. Only on a Workbench this MCP (or an MCP that has ended) started; refused in edit mode " +
        "(start Play with wb_play first). It does not switch mode, change focus or send input.",
      inputSchema: z.object({ maxDimension: z.number().int().min(320).max(3840).default(1600).describe("Longest side of the returned image; never upscaled") }).strict(),
    },
    ({ maxDimension }) => captureViewport(client, config, { maxDimension }, d)
  );
}

export async function captureViewport(
  client: Pick<WorkbenchClient, "call" | "port" | "blockingDialog">,
  config: Pick<Config, "workbenchHost" | "lane">,
  { maxDimension = 1600, canSend }: { maxDimension?: number; canSend?: () => Promise<boolean> } = {},
  d: ViewportDeps = DEPS
) {
      const lane = laneActingRefusal(config, "capture_viewport");
      if (lane) return refuse(lane);
      const held: Held[] = [];
      const ownFolder = async (home: string, ...parts: string[]) => {
        const folder = await holdBelow(home, parts).catch((e) => {
          throw e instanceof LinkRefused ? new Error(`${e.message}; nothing was saved`) : e;
        });
        held.push(folder.held);
        return folder.dir;
      };
      try {
        const local = LOCAL_HOSTS.includes(config.workbenchHost.toLowerCase());
        const state = local ? (await d.ownership(client.port)).state : "foreign";
        if (state === "none") {
          const d = await client.blockingDialog(true);
          return refuse(`refused: the Workbench on port ${client.port} ${d ? `does not listen yet: ${d.text}` : "is not running"}`);
        }
        if (state !== "owned") return refuse(`refused: the Workbench on port ${client.port} was not started by this MCP`);
        if (canSend && !await canSend()) return refuse("refused: Workbench identity changed or the call was cancelled");

        const captures = await ownFolder(d.home, "captures");
        const home = dirname(captures);
        const staging = await ownFolder(home, "captures", "viewport-staging");
        if (basename(home).toLowerCase() !== ".enfusion-mcp") {
          return refuse(`refused: the MCP data folder is really ${home}, and the engine only writes into a folder named .enfusion-mcp. Nothing was captured.`);
        }
        const id = d.suffix();
        const path = join(staging, `emcp-viewport-${id}.png`);
        const published = `viewport-${d.now().toISOString().replace(/[-:Z]/g, "").replace(/[T.]/g, "-")}-${id.slice(0, 8)}`;
        const candidates = [path, `${path}.png`, `${path}.bmp`];
        const start = d.clock();
        const taken = candidates.find((file) => entry(file));
        if (taken) return refuse(`refused: ${taken} already exists`);

        const called = performance.now();
        let reply: { status?: string; message?: string };
        try {
          if (canSend && !await canSend()) return refuse("refused: Workbench identity changed or the call was cancelled");
          reply = await client.call<{ status?: string; message?: string }>("EMCP_WB_Screenshot", { path }, { timeout: CALL_TIMEOUT_MS });
        } catch (e) {
          if (!(e instanceof WorkbenchError) || e.code !== "TIMEOUT") throw e;
          if (namesDialog(e)) return refuse(`refused: ${e.message}${e.maybeSent ? `\nThe engine may still write ${path}.png once the dialog is answered: that can happen after this reply, when the folder is no longer held.` : ""}`);
          return refuse(
            `refused: the screenshot call did not answer within ${CALL_TIMEOUT_MS / 1000} s; a Script Authorization or other dialog may be open (see wb_dialogs or wb_watch). The engine may still write ${path}.png once the dialog is answered: that can happen after this reply, when the folder is no longer held.`
          );
        }
        if (reply.status !== "ok") return refuse(`refused: ${reply.message || "EMCP_WB_Screenshot gave no reason"}`);

        const found = await newFile(candidates, start, d, () => client.blockingDialog());
        if (typeof found === "string") return refuse(found);
        const ms = Math.round(performance.now() - called);

        const { file, format, image: full } = found;
        let saved: string;
        try {
          saved = await publish(held[0], captures, published, format.toLowerCase(), found.bytes);
        } catch (e) {
          return refuse(`refused: the screenshot could not be published (${message(e)}); the staging file is left at ${file}`);
        }
        const left = await removeSame(held[1], file, found.stat);
        const blank = singleColour(full);
        const wanted = Math.min(maxDimension, Math.max(full.width, full.height));
        let side = wanted;
        let image = downscale(full, side);
        let bytes = encodePng(image);
        while (Math.ceil(bytes.length / 3) * 4 >= d.maxBase64) {
          side = Math.floor(side * 0.75);
          if (side < 1) return refuse("refused: the image cannot be made small enough for a reply");
          image = downscale(full, side);
          bytes = encodePng(image);
        }
        const lines = [
          `saved: ${saved}`,
          `produced format: ${format}`,
          `name as produced: ${basename(file)}`,
          `captured size: ${full.width}x${full.height}`,
          `returned size: ${image.width}x${image.height}`,
          ...(side < wanted ? [`made smaller than ${wanted} to keep the reply under the size cap`] : []),
          "method: System.MakeScreenshot (EMCP_WB_Screenshot)",
          blank ? `blank: yes (${blank})` : "blank: no",
          `time from call to file: ${ms} ms`,
          ...(left ? [`staging file left: ${file} (${left})`] : []),
        ];
        return { content: [{ type: "image" as const, data: bytes.toString("base64"), mimeType: "image/png" }, text(lines.join("\n"))] };
      } catch (e) {
        return refuse(`Capture failed: ${message(e)}`);
      } finally {
        for (const folder of held) await folder.release();
      }
}
