import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const READS = new Set([
  "processInfo", "processInfoAsync", "netstat", "findPids", "workbenchCommandLines", "serverProcesses", "clientProcesses", "crashReporters",
  "listProcesses", "probeProcess", "processRecord", "imageOfPid", "imageRows", "findWorkbenchPids", "isWorkbenchCmd", "isAlive",
  "workbenchOwnership", "workbenchIdentity", "isOwned", "readListeners", "pidsOn", "portOwner", "launchRecord",
]);
const MODULES = /(?:^|\/)(?:process|instances|workbench-image|signals|workbench-proc)\.js$/;
const RAW = /Win32_Process|Get-CimInstance|Get-Process|Get-NetTCPConnection|\b(?:netstat|tasklist|wmic)\b/i;
const ROUTE_MODULES = /(?:^|\/)lane-process\.js$/;

const ROUTE = ["src/utils/lane-process.ts", "src/utils/workbench-proc.ts"];
const NOT_CHECKED = [
  "src/tools/wb-diagnose.ts", "src/tools/env-check.ts", "src/tools/wb-dialogs.ts", "src/tools/capture.ts", "src/tools/game.ts",
  "src/tools/server.ts", "src/tools/mission-server.ts", "src/tools/wb-watch-tool.ts", "src/watchdog/wb-watch.ts",
  "src/workbench/client.ts", "src/workbench/status.ts",
];

interface Read {
  unit: string;
  what: string;
}

function unitOf(n: ts.Node): string {
  let member: string | undefined;
  for (let p: ts.Node = n; p.parent; p = p.parent) {
    if (ts.isCallExpression(p) && p.expression.getText().endsWith("registerTool") && ts.isStringLiteral(p.arguments[0])) return p.arguments[0].text;
    if (ts.isClassElement(p) && ts.isClassLike(p.parent)) member ??= p.name?.getText() ?? "constructor";
    if (ts.isSourceFile(p.parent)) {
      if (member) return member;
      if (ts.isVariableStatement(p)) return p.declarationList.declarations[0].name.getText();
      return (ts.isFunctionDeclaration(p) && p.name?.text) || "";
    }
  }
  return "";
}

function reads(text: string): Read[] {
  const found: Read[] = [];
  const routed = new Set<string>();
  const add = (n: ts.Node, what: string) => found.push({ unit: unitOf(n), what });
  const walk = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      if (ts.isImportDeclaration(n) ? n.importClause?.isTypeOnly : n.isTypeOnly) return;
      const named = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause;
      const elements = named && (ts.isNamedImports(named) || ts.isNamedExports(named)) ? named.elements : undefined;
      if (ROUTE_MODULES.test(spec)) {
        for (const e of elements ?? []) routed.add(e.name.text);
      } else if (MODULES.test(spec)) {
        if (!elements) add(n, `${spec} (whole)`);
        else for (const e of elements) {
          const name = (e.propertyName ?? e.name).text;
          if (!e.isTypeOnly && READS.has(name)) add(n, name);
        }
      }
      return;
    }
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || n.expression.getText() === "require")) {
      const [spec] = n.arguments;
      if (spec && ts.isStringLiteralLike(spec) && MODULES.test(spec.text)) add(n, `${spec.text} (whole)`);
    }
    if ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && RAW.test(n.text)) add(n, `raw ${RAW.exec(n.text)![0]}`);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "isAlive") add(n, "isAlive");
    if (ts.isIdentifier(n) && READS.has(n.text) && !routed.has(n.text)) {
      const p = n.parent;
      const named = (ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodDeclaration(p) || ts.isMethodSignature(p)) && p.name === n;
      if (!named && !ts.isTypeQueryNode(p)) add(n, n.text);
    }
    ts.forEachChild(n, walk);
  };
  walk(ts.createSourceFile("x.ts", text, ts.ScriptTarget.ES2022, true));
  return found;
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCES: Record<string, string> = Object.fromEntries(
  (readdirSync(join(ROOT, "src"), { recursive: true }) as string[])
    .map((f) => `src/${f.replaceAll("\\", "/")}`)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => [f, readFileSync(join(ROOT, f), "utf-8")])
);
const gate = (sources: Record<string, string>) =>
  ROUTE.flatMap((file) =>
    reads(sources[file])
      .filter((r) => r.what === "isAlive")
      .map((r) => `${file}: ${r.what} in ${r.unit || "module scope"}`)
  );

describe("the lane route's boundary", () => {
  it("passes src, and lists the callers it does not check", () => {
    for (const file of [...ROUTE, ...NOT_CHECKED]) expect(SOURCES[file], file).toBeDefined();
    expect(gate(SOURCES)).toEqual([]);
  });

  it.each(ROUTE.flatMap((file) => [`isAlive(1);`, `deps.isAlive(1);`].map((plant): [string, string] => [file, plant])))("fails on a call planted in %s: %s", (file, plant) => {
    expect(gate({ ...SOURCES, [file]: `${SOURCES[file]}\n${plant}` })).toEqual([`${file}: isAlive in module scope`]);
  });

  it("lets only lane-process.ts import workbench-proc.ts", () => {
    expect(Object.keys(SOURCES).filter((f) => /from "\.[^"]*workbench-proc\.js"/.test(SOURCES[f]))).toEqual(["src/utils/lane-process.ts"]);
  });

  it("limits lane routing to lifted callers and lets the Workbench watcher import only the bound end", () => {
    const boundEndOnly = [
      "src/tools/wb-watch-tool.ts",
      "src/watchdog/launch.ts",
    ];
    expect(Object.keys(SOURCES).filter((f) => /from "\.[^"]*lane-process\.js"/.test(SOURCES[f])).sort()).toEqual([
      ...boundEndOnly,
      "src/workbench/client.ts",
      "src/workbench/launch-preflight.ts",
    ]);
    for (const file of boundEndOnly) {
      expect(SOURCES[file].match(/^.*from "\.[^"]*lane-process\.js".*$/gm)).toEqual([
        'import { endExactProcess } from "../utils/lane-process.js";',
      ]);
    }
  });

  it("keeps the retired process watcher isolated from every runtime caller", () => {
    const entry = "src/watchdog/proc-watch.ts";
    expect(Object.keys(SOURCES).filter((f) => f !== entry && /\b(?:proc-watch|procWatchLines|startProcWatcher|runProcWatcher|exitedStates)\b/.test(SOURCES[f]))).toEqual([]);
    expect(SOURCES[entry].match(/^import .*$/gm)).toEqual([
      'import { fileURLToPath } from "node:url";',
      'import { resolve } from "node:path";',
    ]);
  });

  it("passes the route, type-only imports and unrelated names", () => {
    expect(reads(`import { laneProcess } from "../utils/lane-process.js"; import type { processInfoAsync } from "../utils/process.js"; import { sleep } from "../utils/process.js"; deps.processInfo(1); type T = typeof processInfoAsync;`)).toEqual([]);
  });
});
