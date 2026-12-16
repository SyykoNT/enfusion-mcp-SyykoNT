import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";

const PACKAGE = "enfusion-mcp-syykont";
const ENDPOINT = `https://registry.npmjs.org/${PACKAGE}/latest`;
const MAX_BYTES = 1024 * 1024;
const TIMEOUT_MS = 5000;

function stableVersion(value: unknown): number[] | undefined {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return;
  const parts = value.split(".").map(Number);
  if (parts.every(Number.isSafeInteger)) return parts;
}

function matchingVersion(text: string, installed: number[], hash: string): string | undefined {
  const manifest = JSON.parse(text);
  if (manifest?.name !== PACKAGE) return;
  const version = stableVersion(manifest.version);
  const firstDifference = version?.findIndex((part, i) => part !== installed[i]) ?? -1;
  if (!version || firstDifference < 0 || version[firstDifference] < installed[firstDifference]) return;
  const builds: unknown = manifest.workbenchBuilds;
  if (!Array.isArray(builds) || !builds.every(h => typeof h === "string" && /^[A-Fa-f0-9]{64}$/.test(h))) return;
  const unique = new Set(builds.map(h => h.toUpperCase()));
  if (unique.size !== builds.length || !unique.has(hash)) return;

  const seen = new Set<string>();
  let depth = 0;
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
    if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
    else if (depth === 1 && key !== undefined) {
      const name = JSON.parse(key);
      if (seen.has(name)) return;
      seen.add(name);
    }
  }
  return manifest.version;
}

const localDrivePath = /^[a-z]:[\\/]/i;

export async function workbenchBuildNotice(stockExe: string, installedVersion: string): Promise<string | undefined> {
  try {
    const installed = stableVersion(installedVersion);
    if (!installed || !localDrivePath.test(stockExe)) return;
    const real = await realpath(stockExe);
    if (!localDrivePath.test(real)) return;
    const file = await open(real, "r");
    const digest = createHash("sha256");
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.size === 0n) return;
      for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
      const after = await stat(stockExe, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size ||
          after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) return;
    } finally {
      await file.close();
    }
    const hash = digest.digest("hex").toUpperCase();

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
    try {
      const reply = await fetch(ENDPOINT, { method: "GET", credentials: "omit", redirect: "error", signal: abort.signal });
      if (reply.status !== 200 || reply.redirected || !reply.body || Number(reply.headers.get("content-length")) > MAX_BYTES) return;
      let bytes = 0;
      const reader = reply.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let text = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BYTES) return;
        text += decoder.decode(value, { stream: true });
      }
      const version = matchingVersion(text + decoder.decode(), installed, hash);
      if (version && !abort.signal.aborted) return `${PACKAGE} ${version} lists the exact SHA-256 of the configured stock Workbench executable.`;
    } finally {
      clearTimeout(timer);
      abort.abort();
    }
  } catch {
  }
}
