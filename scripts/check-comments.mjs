import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const KEEP = /^(\/\/\/\s*<reference\b|(\/\/|\/\*)\s*(@ts-|eslint-|@vitest-|[#@]__PURE__)|\/\*!|#requires\b|#!)/i;

function tsComments(text, path) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found = new Map();
  const add = (ranges) => { for (const r of ranges ?? []) found.set(r.pos, [r.pos, r.end]); };
  const visit = (node) => {
    if (node.getChildCount(source) === 0) {
      add(ts.getLeadingCommentRanges(text, node.getFullStart()));
      add(ts.getTrailingCommentRanges(text, node.getEnd()));
    }
    for (const child of node.getChildren(source)) if (child.kind !== ts.SyntaxKind.JSDoc) visit(child);
  };
  visit(source);
  return [...found.values()].sort((a, b) => a[0] - b[0]);
}

const bySyntax = (pattern) => (text) =>
  [...text.matchAll(pattern)].filter((m) => m[1] !== undefined).map((m) => [m.index + m[0].indexOf(m[1]), m.index + m[0].indexOf(m[1]) + m[1].length]);
const enforce = bySyntax(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g);
const hash = bySyntax(/^[ \t]*(#[^\r\n]*)/gm);

const html = (text) => [
  ...bySyntax(/(<!--[\s\S]*?-->)/g)(text),
  ...[...text.matchAll(/(<style[^>]*>)([\s\S]*?)<\/style>/g)].flatMap((m) =>
    bySyntax(/(\/\*[\s\S]*?\*\/)/g)(m[2]).map((r) => r.map((at) => at + m.index + m[1].length))),
  ...[...text.matchAll(/(<script[^>]*>)([\s\S]*?)<\/script>/g)].flatMap((m) =>
    tsComments(m[2], "inline.js").map((r) => r.map((at) => at + m.index + m[1].length))),
].sort((a, b) => a[0] - b[0]);

export function comments(path, text) {
  const find = /\.(ts|mjs|cjs|js)$/.test(path) ? tsComments : path.endsWith(".c") ? enforce : path.endsWith(".html") ? html : /\.(ps1|yml)$/.test(path) ? hash : undefined;
  return find ? find(text, path).filter(([from, to]) => !KEEP.test(text.slice(from, to))) : [];
}

export function strip(path, text) {
  let out = "", at = 0;
  for (const [from, to] of comments(path, text)) {
    out += text.slice(at, from);
    at = to;
    const lineStart = /(^|\n)[ \t]*$/.exec(out);
    const rest = /^[ \t]*(\r?\n|$)/.exec(text.slice(to));
    if (lineStart && rest) {
      out = out.slice(0, lineStart.index + lineStart[1].length);
      at = to + rest[0].length;
      const blank = /^[ \t]*\r?\n/.exec(text.slice(at));
      if (blank && /(^|\n[ \t]*\r?\n|[{[(]\r?\n)$/.test(out)) at += blank[0].length;
    } else if (rest) out = out.replace(/[ \t]+$/, "");
    else if (/[ \t]$/.test(out) || lineStart) {
      at += /^[ \t]*/.exec(text.slice(to))[0].length;
      if (!lineStart && /[)}\],;]/.test(text[at])) out = out.replace(/[ \t]+$/, "");
    }
  }
  return out + text.slice(at);
}

export const codeFiles = () => execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\n").filter((f) => f && !/^tests\/fixtures\/.*\.html$/.test(f));

if (process.argv[1]?.endsWith("check-comments.mjs")) {
  const fix = process.argv.includes("--fix");
  let count = 0;
  for (const path of codeFiles()) {
    if (!/\.(ts|mjs|cjs|js|c|html|ps1|yml)$/.test(path)) continue;
    const text = readFileSync(path, "utf8");
    const found = comments(path, text);
    count += found.length;
    if (fix && found.length) writeFileSync(path, strip(path, text));
    else for (const [from] of found) console.error(`${path}:${text.slice(0, from).split("\n").length}: code comment`);
  }
  console.log(`${count} code comments ${fix ? "removed" : "found"}`);
  if (count && !fix) process.exitCode = 1;
}
