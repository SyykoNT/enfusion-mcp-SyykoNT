import { linkSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { toolsetsDoc, writeToolsetsDoc } from "../../scripts/toolsets-doc.js";
import { TOOLSETS } from "../../src/toolsets.js";
import { rmSync } from "../helpers/rm-tree.js";

const start = "<!-- toolsets:start -->";
const end = "<!-- toolsets:end -->";
const realDoc = new URL("../../docs/TOOLS.md", import.meta.url);
const dirs: string[] = [];

function tempCopy(contents: Buffer | string): string {
  const dir = mkdtempSync(join(tmpdir(), "toolsets-doc-"));
  dirs.push(dir);
  const path = join(dir, "TOOLS.md");
  writeFileSync(path, contents);
  return path;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function expectPresetNames(block: string, toolsets: Readonly<Record<string, readonly string[]>>): void {
  const sections = block.trim().split(/(?=^### )/m);
  const listed = new Map<string, string[]>();
  for (const section of sections) {
    const preset = section.match(/^### `([^`]+)`\n/)?.[1] ?? "";
    const base = section.match(/^Everything in \[`([^`]+)`\]\(#\1\), plus:$/m)?.[1];
    const own = [...section.matchAll(/^\| `([^`]+)` \|$/gm)].map(([, name]) => name);
    expect(own.filter((name) => base !== undefined && listed.get(base)?.includes(name))).toEqual([]);
    listed.set(preset, [...(base === undefined ? [] : listed.get(base) ?? []), ...own].sort());
  }
  expect([...listed]).toEqual(Object.entries(toolsets).map(
    ([preset, names]) => [preset, [...names].sort()],
  ));
}

it("lists each preset as the largest earlier preset it contains plus its own tools", () => {
  const block = toolsetsDoc(TOOLSETS);
  expect(block).toContain("### `coalition`\n\nEverything in [`missions`](#missions), plus:\n");
  expect(block).toContain("### `missions`\n\nEverything in [`core`](#core), plus:\n");
  expect(block).toContain("### `modding`\n\nEverything in [`core`](#core), plus:\n");
  expect(block).not.toMatch(/### `core`\n\nEverything/);
  const coalition = block.slice(block.indexOf("### `coalition`"));
  expect([...coalition.matchAll(/^\| `([^`]+)` \|$/gm)].map(([, name]) => name)).toEqual([
    "coalition_doctor", "coalition_pr_synopsis", "gearscript_inspect", "mission_border", "mission_git", "mission_inspect",
    "mission_names", "mission_pr_draft", "mission_preflight", "mission_qa_lint", "mission_test_addon", "mission_validate",
    "server_params",
  ]);
});

it("pins the marker pair, generated block and actual tool names for each preset", () => {
  const doc = readFileSync(realDoc, "utf8").replaceAll("\r\n", "\n");
  const [prefix, rest, duplicateStart] = doc.split(start);
  expect(duplicateStart).toBeUndefined();
  expect(prefix).not.toContain(end);
  expect(rest).toBeDefined();
  const parts = rest.split(end);
  expect(parts).toHaveLength(2);
  const [block] = parts;
  expect(block).toBe(`\n\n${toolsetsDoc(TOOLSETS)}\n\n`);
  expectPresetNames(block, TOOLSETS);
});

it("updates only the marker block of a CRLF copy and is byte-idempotent", () => {
  const original = readFileSync(realDoc, "utf8").replace(/\r?\n/g, "\r\n");
  const path = tempCopy(original);
  const fixture = { ...TOOLSETS, core: ["wb_close"] };
  writeToolsetsDoc(path, fixture);
  const updated = readFileSync(path);
  expect(updated).not.toEqual(Buffer.from(original));
  const from = updated.indexOf(start) + start.length;
  const to = updated.indexOf(end);
  expect(updated.subarray(0, from)).toEqual(Buffer.from(original.slice(0, original.indexOf(start) + start.length)));
  expect(updated.subarray(to)).toEqual(Buffer.from(original.slice(original.indexOf(end))));
  const block = updated.subarray(from, to).toString("utf8");
  expect(block).not.toMatch(/(?<!\r)\n/);
  expectPresetNames(block.replaceAll("\r\n", "\n"), fixture);
  writeToolsetsDoc(path, fixture);
  expect(readFileSync(path)).toEqual(updated);
});

it.each([
  ["no pair", "No markers"],
  ["two pairs", `${start}\n${end}\n${start}\n${end}`],
  ["misordered pair", `${end}\n${start}`],
])("refuses %s without changing the file", (_label, contents) => {
  const path = tempCopy(contents);
  expect(() => writeToolsetsDoc(path, TOOLSETS)).toThrow("Expected exactly one toolsets marker pair in order.");
  expect(readFileSync(path)).toEqual(Buffer.from(contents));
});

it("refuses to update a hard-linked output", () => {
  const contents = `${start}\n${end}`;
  const path = tempCopy(contents);
  const alias = `${path}.link`;
  linkSync(path, alias);
  expect(() => writeToolsetsDoc(alias, TOOLSETS)).toThrow("Toolset documentation must be a regular file");
  expect(readFileSync(path, "utf8")).toBe(contents);
});
