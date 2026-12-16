import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function parseHttpPort(value: string): number {
  const text = value.trim();
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    throw new Error("ENFUSION_HTTP_PORT is not a port from 1 to 65535. Not starting; no stdio fallback runs.");
  }
  return port;
}

export const allowedHosts = (port: number) => [`127.0.0.1:${port}`, `localhost:${port}`];
export const allowedOrigins = (port: number) => allowedHosts(port).map((host) => `http://${host}`);

const digest = (text: string) => createHash("sha256").update(text).digest();

export function refusal(req: IncomingMessage, port: number, token: string): 403 | 401 | undefined {
  const { host, origin, authorization } = req.headersDistinct;
  if (host?.length !== 1 || !allowedHosts(port).includes(host[0].toLowerCase())) return 403;
  if (origin && (origin.length !== 1 || !allowedOrigins(port).includes(origin[0]))) return 403;
  if (authorization?.length !== 1 || !timingSafeEqual(digest(authorization[0]), digest(`Bearer ${token}`))) return 401;
  return undefined;
}
