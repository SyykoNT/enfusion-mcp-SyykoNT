import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { readFileSync, writeFileSync, renameSync, rmSync, existsSync, statSync, lstatSync, openSync, closeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";
import { listVehicles, vehicleEtPath, isSafeVehicleRelPath, isInsideAddon } from "./discover.js";
import { resolveEngineFields } from "./resolve-engine.js";
import { resolveChassis } from "./resolve-chassis.js";
import { planBlockWrites } from "./et-write.js";
import { assertWritable } from "../utils/safe-path.js";
import { laneFileRefusal } from "../utils/lane-acting.js";
import type { Config } from "../config.js";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");
const TUNER_HTML_PATH = join(PUBLIC_DIR, "tuner.html");
const MF2002_JS_PATH = join(PUBLIC_DIR, "mf2002.js");

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
  });
  res.end(data);
}

export const MAX_BODY_BYTES = 1024 * 1024;

class BodyTooLarge extends Error {}

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        req.removeAllListeners("data");
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

const ownHosts = (req: IncomingMessage) => [`127.0.0.1:${req.socket.localPort}`, `localhost:${req.socket.localPort}`];

function isOwnHost(req: IncomingMessage): boolean {
  const host = req.headers.host?.toLowerCase();
  return !!host && ownHosts(req).includes(host);
}

function isOwnOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin?.toLowerCase();
  return origin === undefined || ownHosts(req).some((h) => origin === `http://${h}`);
}

const isLocked = (e: unknown) => ["EPERM", "EACCES", "EBUSY"].includes((e as NodeJS.ErrnoException).code ?? "");

function writeAtomic(filePath: string, text: string): void {
  const tmp = join(dirname(filePath), `.${basename(filePath)}.tuning-tmp`);
  if (lstatSync(tmp, { throwIfNoEntry: false })) throw Object.assign(new Error(`${tmp} already exists`), { code: "EEXIST", path: tmp });
  const fd = openSync(tmp, "wx");
  try {
    try {
      writeFileSync(fd, text, "utf-8");
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      Object.assign(e as Error, { leftover: tmp });
    }
    throw e;
  }
}

const RELOAD_REMINDER =
  "Written to disk. If this vehicle prefab is open in Workbench, reload it. " +
  "Workbench silently reverts external file edits to a prefab it has open.";

export type WorkbenchNotifier = (relPath: string) => Promise<string | null>;

export function createTuningServer(
  config: Config,
  addonPath: string,
  extractedPath?: string,
  allowWrite = false,
  notifyWorkbench?: WorkbenchNotifier,
  readBase?: (rel: string) => string | null
): Server {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");

      if (!isOwnHost(req) || (req.method === "POST" && !isOwnOrigin(req))) {
        sendJson(res, 403, {
          status: "error",
          message: `Cross-site or foreign-host requests are refused. Open the page at http://127.0.0.1:${req.socket.localPort}/.`,
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/") {
        const html = readFileSync(TUNER_HTML_PATH, "utf-8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }

      if (req.method === "GET" && url.pathname === "/mf2002.js") {
        res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
        res.end(readFileSync(MF2002_JS_PATH, "utf-8"));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/vehicles") {
        sendJson(res, 200, { status: "ok", vehicles: listVehicles(addonPath) });
        return;
      }

      const match = /^\/api\/vehicles\/(.+)$/.exec(url.pathname);
      if (match && (req.method === "GET" || req.method === "POST")) {
        let rel: string;
        try {
          rel = decodeURIComponent(match[1]);
        } catch {
          sendJson(res, 400, { status: "error", message: "Invalid vehicle path" });
          return;
        }
        if (!isSafeVehicleRelPath(rel)) {
          sendJson(res, 400, { status: "error", message: "Invalid vehicle path" });
          return;
        }
        const filePath = vehicleEtPath(addonPath, rel);
        if (!existsSync(filePath)) {
          sendJson(res, 404, { status: "error", message: `Not found: ${rel}` });
          return;
        }
        if (!isInsideAddon(addonPath, filePath)) {
          sendJson(res, 400, { status: "error", message: "Invalid vehicle path" });
          return;
        }

        if (req.method === "GET") {
          const modText = readFileSync(filePath, "utf-8");
          const fields = resolveEngineFields({ modText, relPath: rel, addonPath, extractedPath, readBase });
          const chassis = resolveChassis({ modText, relPath: rel, addonPath, extractedPath, readBase });
          const mtimeMs = statSync(filePath).mtimeMs;
          sendJson(res, 200, { status: "ok", vehicle: rel, fields, chassis, mtimeMs });
          return;
        }

        if (!allowWrite) {
          sendJson(res, 403, {
            status: "error",
            message:
              "This server is read-only. Edit the prefab in Workbench; the page picks the change up automatically. " +
              "Start it without ENFUSION_TUNING_READONLY=1 to allow writing.",
          });
          return;
        }

        const laneHeld = laneFileRefusal(config, "tuning server writes");
        if (laneHeld) {
          sendJson(res, 403, { status: "error", message: laneHeld });
          return;
        }

        const contentType = req.headers["content-type"];
        if (typeof contentType !== "string" || contentType.split(";")[0].trim().toLowerCase() !== "application/json") {
          sendJson(res, 400, { status: "error", message: "Content-Type must be application/json" });
          return;
        }

        const tooLarge = () => {
          req.resume();
          sendJson(res, 413, { status: "error", message: `Request body is larger than ${MAX_BODY_BYTES} bytes` });
        };
        if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) {
          tooLarge();
          return;
        }
        let rawBody: string;
        try {
          rawBody = await readBody(req);
        } catch (e) {
          if (!(e instanceof BodyTooLarge)) throw e;
          tooLarge();
          return;
        }
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { status: "error", message: "Invalid JSON body" });
          return;
        }

        let written: string[];
        try {
          const raw = readFileSync(filePath);
          const original = raw.toString("utf-8");
          if (!Buffer.from(original, "utf-8").equals(raw)) {
            sendJson(res, 409, { status: "error", message: `${rel} is not valid UTF-8, so it cannot be edited byte-safely. Nothing was written.` });
            return;
          }
          const plan = planBlockWrites(original, (parsedBody as { changes?: unknown } | null)?.changes);
          if (!plan.ok) {
            sendJson(res, plan.status, { status: "error", message: `${rel}: ${plan.message}`, errors: plan.errors });
            return;
          }
          try {
            assertWritable(config, addonPath, filePath, dirname(filePath));
          } catch (e) {
            sendJson(res, 403, { status: "error", message: e instanceof Error ? e.message : String(e) });
            return;
          }
          writeAtomic(filePath, plan.text);
          written = plan.written;
        } catch (e) {
          const { code, path: tmp, leftover } = e as NodeJS.ErrnoException & { leftover?: string };
          const stuck = leftover && `The temp file ${leftover} could not be removed. Remove it and try again.`;
          if (code === "EEXIST" && !leftover) {
            sendJson(res, 409, {
              status: "error",
              message: `${rel}: the temp file ${tmp} already exists, so it was left untouched. Nothing was changed. Remove it and try again.`,
            });
            return;
          }
          if (!isLocked(e)) {
            if (stuck) (e as Error).message += `. The prefab was not replaced. ${stuck}`;
            throw e;
          }
          sendJson(res, 409, {
            status: "error",
            message: `${rel} is locked or read-only (Workbench may have it open), so it was not replaced. ${stuck ?? "Nothing was changed."}`,
          });
          return;
        }

        let workbench: string | null = null;
        if (notifyWorkbench) {
          try {
            workbench = await notifyWorkbench(rel);
          } catch (e) {
            workbench = `Workbench not notified: ${e instanceof Error ? e.message : String(e)}`;
          }
        }

        sendJson(res, 200, {
          status: "ok",
          vehicle: rel,
          written,
          message: RELOAD_REMINDER,
          workbench,
        });
        return;
      }

      sendJson(res, 404, { status: "error", message: "Not found" });
    } catch (e) {
      sendJson(res, 500, { status: "error", message: e instanceof Error ? e.message : String(e) });
    }
  });
}
