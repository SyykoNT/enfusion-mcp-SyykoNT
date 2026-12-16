import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import { packedVfs } from "../pak/stack.js";
import { PakVirtualFS } from "../pak/vfs.js";
import { resolveGameDataPath, findLooseFile, findGproj } from "./game-paths.js";
import { logger } from "./logger.js";
import { mergeNode } from "../formats/config-override.js";
import { parse, serialize } from "../formats/enfusion-text.js";

export interface ParsedComponent {
  guid: string;
  typeName: string;
  rawBody: string;
}

export interface AncestorLevel {
  path: string;
  depth: number;
  entityClass: string;
  components: Map<string, ParsedComponent>;
  rawContent: string;
}

export interface MergedComponent {
  comp: ParsedComponent;
  source: AncestorLevel;
}

export function stripGuid(ref: string): string {
  return ref.replace(/^\{[0-9A-Fa-f]{16}\}/, "");
}

export function parseParentPath(text: string): { entityClass: string; parentPath: string | null } {
  const content = text.replace(/^\uFEFF/, "");
  const m = /^(\w+)\s*:\s*"\{[0-9A-Fa-f]{16}\}([^"]+)"\s*\{/m.exec(content);
  if (m) return { entityClass: m[1], parentPath: m[2] };
  const m2 = /^(\w+)\s*:\s*"([^"]+\.et)"\s*\{/m.exec(content);
  if (m2) return { entityClass: m2[1], parentPath: m2[2] };
  const m3 = /^(\w+)\s*\{/m.exec(content);
  return { entityClass: m3 ? m3[1] : "Unknown", parentPath: null };
}

function extractComponentsBlock(content: string): string {
  const m = /^[ \t]*components\s*\{/m.exec(content);
  if (!m || m.index === undefined) return "";
  const openPos = content.indexOf("{", m.index + m[0].length - 1);
  let depth = 1;
  let i = openPos + 1;
  while (i < content.length && depth > 0) {
    if (content[i] === "{") depth++;
    else if (content[i] === "}") depth--;
    i++;
  }
  return content.slice(openPos + 1, i - 1);
}

export function parseComponents(content: string): Map<string, ParsedComponent> {
  const result = new Map<string, ParsedComponent>();
  const block = extractComponentsBlock(content);
  if (!block) return result;

  const re = /^[ \t]*(\w+)\s+"\{([0-9A-Fa-f]{16})\}"(?:[^{"\\]|"[^"]*")*\{/gm;
  let match: RegExpExecArray | null;

  while ((match = re.exec(block)) !== null) {
    const typeName = match[1];
    const guid = match[2];
    const openBrace = block.indexOf("{", match.index + match[0].length - 1);
    let depth = 1;
    let i = openBrace + 1;
    while (i < block.length && depth > 0) {
      if (block[i] === "{") depth++;
      else if (block[i] === "}") depth--;
      i++;
    }
    const rawBody = block.slice(openBrace + 1, i - 1);
    result.set(guid, { guid, typeName, rawBody });
    re.lastIndex = i;
  }

  return result;
}

export function readEtFile(path: string, config: Config, projectPath?: string): string | null {
  const bare = stripGuid(path);

  const base = projectPath || config.projectPath;
  if (base) {
    const direct = join(base, bare);
    if (existsSync(direct)) {
      try { return readFileSync(direct, "utf-8"); } catch (e) { logger.debug(`Failed to read ${direct}: ${e}`); }
    }
    const packed = projectPath ? packedVfs(projectPath) : null;
    if (packed?.exists(bare)) return packed.readTextFile(bare);
    if (!findGproj(base)) try {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = join(base, entry.name, bare);
        if (existsSync(candidate)) {
          try { return readFileSync(candidate, "utf-8"); } catch (e) { logger.debug(`Failed to read ${candidate}: ${e}`); }
        }
      }
    } catch (e) { logger.debug(`Cannot read addon dir ${base}: ${e}`); }
  }

  if (config.extractedPath) {
    const found = findLooseFile(config.extractedPath, bare);
    if (found) {
      try { return readFileSync(found, "utf-8"); } catch (e) { logger.debug(`Failed to read extracted ${found}: ${e}`); }
    }
  }

  const gameDataPath = resolveGameDataPath(config.gamePath);
  if (gameDataPath) {
    const found = findLooseFile(gameDataPath, bare);
    if (found) {
      try { return readFileSync(found, "utf-8"); } catch (e) { logger.debug(`Failed to read loose ${found}: ${e}`); }
    }
  }

  const pakVfs = PakVirtualFS.get(config.gamePath);
  if (pakVfs && pakVfs.exists(bare)) {
    const twins = pakVfs.caseTwins(bare);
    if (twins) throw new Error(`${bare} is two files whose paths differ only in case (${twins.join(", ")}); neither is served`);
    try { return pakVfs.readTextFile(bare); } catch (e) { logger.debug(`Failed to read pak ${bare}: ${e}`); }
  }

  return null;
}

const MAX_DEPTH = 20;

export function walkChain(
  startPath: string,
  config: Config,
  projectPath?: string,
  startContent?: string
): { levels: AncestorLevel[]; warnings: string[] } {
  const levels: AncestorLevel[] = [];
  const warnings: string[] = [];
  const visited = new Set<string>();
  let start = startContent;
  let gameOnly = false;

  function visit(path: string, from?: string): void {
    const bare = stripGuid(path);
    const fallback = !gameOnly && from === bare.toLowerCase();
    if (fallback) gameOnly = true;
    const key = (gameOnly ? "game:" : "") + bare.toLowerCase();
    if (visited.has(key)) {
      warnings.push(`Cycle detected: ${bare}`);
      return;
    }
    if (levels.length >= MAX_DEPTH) {
      warnings.push(`Chain truncated at depth ${MAX_DEPTH}`);
      return;
    }
    visited.add(key);

    const content = start ?? (gameOnly ? readEtFile(bare, { ...config, projectPath: "" }) : readEtFile(bare, config, projectPath));
    start = undefined;
    if (!content) {
      warnings.push(fallback ? `Cycle detected: ${bare}` : `Could not read: ${bare}`);
      return;
    }

    const { entityClass, parentPath } = parseParentPath(content);

    if (parentPath) visit(parentPath, bare.toLowerCase());

    levels.push({
      path: bare,
      depth: -1,
      entityClass,
      components: parseComponents(content),
      rawContent: content,
    });
  }

  visit(startPath);
  levels.forEach((l, i) => { l.depth = i; });

  return { levels, warnings };
}

export function parseTopLevelComponents(content: string): Map<string, ParsedComponent> {
  const result = new Map<string, ParsedComponent>();
  const block = extractComponentsBlock(content);
  if (!block) return result;

  let i = 0;
  const len = block.length;

  while (i < len) {
    while (i < len && (block[i] === " " || block[i] === "\t" || block[i] === "\n" || block[i] === "\r")) i++;
    if (i >= len) break;

    const m = /^(\w+)\s+"\{([0-9A-Fa-f]{16})\}"(?:[^{"\\]|"[^"]*")*\{/.exec(block.slice(i));
    if (m) {
      const typeName = m[1];
      const guid = m[2];
      const openBrace = i + m[0].length - 1;
      let depth = 1;
      let j = openBrace + 1;
      while (j < len && depth > 0) {
        if (block[j] === "{") depth++;
        else if (block[j] === "}") depth--;
        j++;
      }
      const rawBody = block.slice(openBrace + 1, j - 1);
      result.set(guid, { guid, typeName, rawBody });
      i = j;
    } else {
      while (i < len && block[i] !== "\n") i++;
    }
  }

  return result;
}

function mergeBodies(base: ParsedComponent, over: ParsedComponent): ParsedComponent {
  const node = (c: ParsedComponent) => parse(`${c.typeName} "{${c.guid}}" {${c.rawBody}}`);
  try {
    const text = serialize(mergeNode(node(base), node(over)));
    return { ...over, rawBody: text.slice(text.indexOf("\n"), text.lastIndexOf("}")) };
  } catch {
    return over;
  }
}

export function mergeAncestryComponents(levels: AncestorLevel[], properties = true): Map<string, MergedComponent> {
  const merged = new Map<string, MergedComponent>();
  for (const level of levels) {
    for (const [guid, comp] of level.components) {
      const prior = merged.get(guid)?.comp;
      merged.set(guid, { comp: prior && properties ? mergeBodies(prior, comp) : comp, source: level });
    }
  }
  return merged;
}

export function mergeTopLevelComponents(levels: AncestorLevel[]): Map<string, MergedComponent> {
  const merged = new Map<string, MergedComponent>();
  for (const level of levels) {
    for (const [guid, comp] of parseTopLevelComponents(level.rawContent)) {
      merged.set(guid, { comp, source: level });
    }
  }
  return merged;
}
