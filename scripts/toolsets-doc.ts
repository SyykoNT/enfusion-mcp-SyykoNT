import { lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TOOLSETS } from "../src/toolsets.js";

type Toolsets = Readonly<Record<string, readonly string[]>>;
const start = "<!-- toolsets:start -->";
const end = "<!-- toolsets:end -->";

export function presetBase(toolsets: Toolsets, preset: string): string | undefined {
  const names = new Set(toolsets[preset]);
  let base: string | undefined;
  for (const [other, list] of Object.entries(toolsets)) {
    if (other === preset) break;
    if (list.length < names.size && list.every((name) => names.has(name)) &&
        (base === undefined || list.length > toolsets[base].length)) base = other;
  }
  return base;
}

export function toolsetsDoc(toolsets: Toolsets): string {
  return Object.entries(toolsets).map(([preset, names]) => {
    const base = presetBase(toolsets, preset);
    const inherited = new Set(base === undefined ? [] : toolsets[base]);
    return [
      `### \`${preset}\``,
      "",
      ...(base === undefined ? [] : [`Everything in [\`${base}\`](#${base}), plus:`, ""]),
      "| Tool |",
      "|---|",
      ...names.filter((name) => !inherited.has(name)).map((name) => `| \`${name}\` |`),
    ].join("\n");
  }).join("\n\n");
}

export function writeToolsetsDoc(path: string, toolsets: Toolsets): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || realpathSync(path) !== resolve(path)) {
    throw new Error("Toolset documentation must be a regular file reached without links.");
  }
  const before = readFileSync(path);
  const first = before.indexOf(start);
  const from = first + start.length;
  const to = before.indexOf(end);
  if (first < 0 || to < from || before.indexOf(start, from) !== -1 ||
      before.indexOf(end, to + end.length) !== -1) {
    throw new Error("Expected exactly one toolsets marker pair in order.");
  }
  const newline = before[from] === 13 && before[from + 1] === 10 ? "\r\n" : "\n";
  const block = Buffer.from(`\n\n${toolsetsDoc(toolsets)}\n\n`.replaceAll("\n", newline));
  if (block.equals(before.subarray(from, to))) return;

  const temp = mkdtempSync(join(dirname(path), ".toolsets-doc-"));
  try {
    const output = join(temp, "TOOLS.md");
    writeFileSync(output, Buffer.concat([before.subarray(0, from), block, before.subarray(to)]), { mode: stat.mode });
    renameSync(output, path);
  } finally {
    rmSync(temp, { recursive: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  writeToolsetsDoc(fileURLToPath(new URL("../docs/TOOLS.md", import.meta.url)), TOOLSETS);
}
