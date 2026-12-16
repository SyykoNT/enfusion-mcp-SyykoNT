import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../utils/logger.js";
import { linkOnPath } from "../utils/instances.js";
import { LinkRefused, hold, homeHeld, homeMkdir, homeRemove, homeReplace, inHome } from "../utils/held-files.js";
import type { DocSource } from "./source-local.js";

export const REMOTE_BASE_URL =
  "https://community.bistudio.com/wikidata/external-data/arma-reforger/";

export const REMOTE_DIRS = {
  enfusion: "EnfusionScriptAPIPublic",
  arma: "ArmaReforgerScriptAPIPublic",
} as const;

const INDEX_PAGES = ["annotated.html", "hierarchy.html", "topics.html", "pages.html"];
const PAGE_PATTERN = /^(interface[A-Za-z][\w-]*|group__\w+|Page_\w+)\.html$/;
const CONCURRENCY = 8;
const RETRIES = 3;

async function fetchPage(url: string): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "enfusion-mcp-scraper/0.1.0" },
      });
      if (res.status === 404) throw Object.assign(new Error(`HTTP 404 for ${url}`), { fatal: true });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.text();
    } catch (e) {
      if ((e as { fatal?: boolean }).fatal || attempt >= RETRIES) throw e;
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
}

export function extractPageLinks(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/href="([^"#?]+)/g)) {
    if (PAGE_PATTERN.test(m[1]) && !m[1].includes("-members")) out.add(m[1]);
  }
  return [...out];
}

async function clearHomeCache(dir: string): Promise<void> {
  await homeHeld(dir, async () => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".emcp-pin-")) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await clearHomeCache(path);
      else await homeRemove(path);
    }
  });
  if (!(await homeRemove(dir, undefined, { kind: "folder" }))) throw new LinkRefused(`${dir} changed to a link or is not a folder`);
}

export async function downloadDocs(
  source: "enfusion" | "arma",
  cacheDir: string,
  resume = false,
  fallback: DocSource | null = null
): Promise<string> {
  if (!resume) {
    const link = linkOnPath(cacheDir);
    if (link) throw new Error(`${link} is a junction or symbolic link, so ${cacheDir} is not deleted`);
    if (existsSync(cacheDir)) {
      const parent = dirname(cacheDir);
      if (inHome(cacheDir)) await clearHomeCache(cacheDir);
      else {
        const held = await hold(parent, { pin: process.platform === "win32" });
        if (!held) throw new Error(`${parent} could not be held, so ${cacheDir} is not deleted`);
        try {
          rmSync(cacheDir, { recursive: true, force: true });
        } finally {
          await held.release();
        }
      }
    }
  }
  await homeMkdir(cacheDir);
  const base = `${REMOTE_BASE_URL}${REMOTE_DIRS[source]}/`;

  const pages = new Set<string>();
  for (const index of INDEX_PAGES) {
    try {
      const html = await fetchPage(base + index);
      await homeReplace(join(cacheDir, index), html);
      for (const link of extractPageLinks(html)) pages.add(link);
    } catch (e) {
      if (e instanceof LinkRefused) throw e;
      logger.warn(`Could not fetch ${base}${index}: ${e}`);
    }
  }
  if (!existsSync(join(cacheDir, "annotated.html"))) {
    throw new Error(`Could not download ${base}annotated.html`);
  }

  const todo = [...pages].filter((p) => !(resume && existsSync(join(cacheDir, p))));
  logger.info(`${source}: ${pages.size} pages linked, ${todo.length} to download from ${base}`);

  let done = 0;
  const failed: string[] = [];
  const worker = async () => {
    for (let name = todo.pop(); name; name = todo.pop()) {
      try {
        await homeReplace(join(cacheDir, name), await fetchPage(base + name));
      } catch (e) {
        if (e instanceof LinkRefused) throw e;
        failed.push(name);
        logger.warn(`Failed ${name}: ${e}`);
      }
      if (++done % 500 === 0) logger.info(`  ${source}: ${done} pages downloaded...`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const missing: string[] = [];
  for (const name of failed) {
    const html = fallback?.read(name);
    if (html) await homeReplace(join(cacheDir, name), html);
    else missing.push(name);
  }
  if (failed.length) {
    logger.warn(
      `${source}: ${failed.length} pages failed to download, ${failed.length - missing.length} taken from local Workbench docs, ${missing.length} missing`
    );
  }
  if (missing.length) throw new Error(`${source}: ${missing.length} pages missing (e.g. ${missing[0]}); data/ left untouched. Re-run with --resume.`);
  return cacheDir;
}
