import { ENGINE_FIELD_KEYS, type EngineFields } from "./engine-conf.js";

export interface BlockRange {
  openLine: number;
  closeLine: number;
}

export interface EngineBlockLocation extends BlockRange {
  inheritance?: string;
  fieldIndent: string;
}

export function countUnquotedBraces(line: string): number {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && line[i - 1] !== "\\") {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
  }
  return depth;
}

export function findRootOpenLine(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (countUnquotedBraces(lines[i]) > 0) return i;
  }
  return -1;
}

export function findChildBlock(
  lines: string[],
  parent: BlockRange,
  firstToken: string
): BlockRange | null {
  let depth = 0;
  for (let i = parent.openLine + 1; i < parent.closeLine; i++) {
    const line = lines[i];
    if (depth === 0) {
      const trimmed = line.trim();
      if (trimmed.split(/\s+/)[0] === firstToken && countUnquotedBraces(line) > 0) {
        let d = countUnquotedBraces(line);
        let j = i;
        while (d > 0 && j + 1 < lines.length) {
          j++;
          d += countUnquotedBraces(lines[j]);
        }
        return { openLine: i, closeLine: j };
      }
    }
    depth += countUnquotedBraces(line);
  }
  return null;
}

export function findEngineBlock(text: string): EngineBlockLocation | null {
  const lines = text.split(/\r?\n/);
  const rootOpen = findRootOpenLine(lines);
  if (rootOpen === -1) return null;

  let d = countUnquotedBraces(lines[rootOpen]);
  let rootClose = rootOpen;
  while (d > 0 && rootClose + 1 < lines.length) {
    rootClose++;
    d += countUnquotedBraces(lines[rootClose]);
  }
  const root: BlockRange = { openLine: rootOpen, closeLine: rootClose };

  const components = findChildBlock(lines, root, "components");
  if (!components) return null;
  const sim0 = findChildBlock(lines, components, "VehicleWheeledSimulation");
  if (!sim0) return null;
  const sim = findChildBlock(lines, sim0, "Simulation");
  if (!sim) return null;
  const engine = findChildBlock(lines, sim, "Engine");
  if (!engine) return null;

  const header = lines[engine.openLine];
  const refMatch = /:\s*"([^"]+)"/.exec(header);
  const headerIndent = /^(\s*)/.exec(header)![1];

  let fieldIndent = headerIndent + " ";
  for (let i = engine.openLine + 1; i < engine.closeLine; i++) {
    if (lines[i].trim() !== "") {
      fieldIndent = /^(\s*)/.exec(lines[i])![1];
      break;
    }
  }

  return {
    openLine: engine.openLine,
    closeLine: engine.closeLine,
    inheritance: refMatch ? refMatch[1] : undefined,
    fieldIndent,
  };
}

const FIELD_LINE_RE = /^(\s*)([A-Za-z][A-Za-z0-9_]*)\s+(-?\d+(?:\.\d+)?)\s*$/;

export function readEngineFieldsFromBlock(
  text: string,
  loc: BlockRange
): Partial<EngineFields> {
  const lines = text.split(/\r?\n/);
  const found: Partial<EngineFields> = {};
  let depth = 0;
  for (let i = loc.openLine + 1; i < loc.closeLine; i++) {
    const line = lines[i];
    if (depth === 0) {
      const m = FIELD_LINE_RE.exec(line);
      if (m && (ENGINE_FIELD_KEYS as string[]).includes(m[2])) {
        found[m[2] as keyof EngineFields] = parseFloat(m[3]);
      }
    }
    depth += countUnquotedBraces(line);
  }
  return found;
}

export function findParentReference(text: string): string | null {
  const lines = text.split(/\r?\n/);
  const rootOpen = findRootOpenLine(lines);
  if (rootOpen === -1) return null;
  const m = /:\s*"([^"]+)"/.exec(lines[rootOpen]);
  return m ? m[1] : null;
}
