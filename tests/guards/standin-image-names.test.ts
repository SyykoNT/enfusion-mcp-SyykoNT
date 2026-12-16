import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const gated = new Map([
  ["tests/tools/game-start-lock.test.ts", "W2 stop checks the real generic client's exact image and held record."],
  ["tests/scripts/new-workbench-lane-native.fixture.ps1", "Invoke-LaneSetup generates its own image name; setup checks its actual suspended birth and listener."],
]);
const matchingImage = (text: string) => {
  const image = text.split(/[/\\]/).at(-1)!;
  return /^ArmaReforger|Workbench/i.test(image);
};
const exeTokens = /["'`]([^"'`\r\n]+\.exe)["'`]|([$\w.{}-]+\.exe)\b/gi;

function scanTs(file: string, source: string): string[] {
  if (!/ArmaReforger|Workbench/i.test(source)) return [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const host = ts.createCompilerHost({ noLib: true, noResolve: true, types: [] });
  host.getSourceFile = (path) => path === file ? tree : undefined;
  const checker = ts.createProgram([file], { noLib: true, noResolve: true, types: [] }, host).getTypeChecker();
  const findings = new Set<string>();
  const writes = new Map<ts.Symbol, ts.Expression[]>();
  function collect(node: ts.Node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      const symbol = checker.getSymbolAtLocation(node.left);
      if (symbol) writes.set(symbol, [...(writes.get(symbol) ?? []), node.right]);
    }
    ts.forEachChild(node, collect);
  }
  collect(tree);

  function inspect(node: ts.Node, allowed = false, seen = new Set<ts.Node>()) {
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const decl = symbol?.valueDeclaration;
      if (decl && (ts.isVariableDeclaration(decl) || ts.isParameter(decl)) && decl.initializer) {
        inspect(decl.initializer, allowed, seen);
      }
      if (symbol) for (const write of writes.get(symbol) ?? []) inspect(write, allowed, seen);
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const value = ts.isTemplateExpression(node) ? node.head.text + node.templateSpans.map((span) => {
        const decl = ts.isIdentifier(span.expression) ? checker.getSymbolAtLocation(span.expression)?.valueDeclaration : undefined;
        const text = decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isStringLiteralLike(decl.initializer)
          ? decl.initializer.text : "*";
        return text + span.literal.text;
      }).join("") : node.text;
      const command = value.match(/^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/);
      const image = command?.[1] ?? command?.[2] ?? command?.[3] ?? "";
      if ((matchingImage(value) || matchingImage(image)) && !allowed) {
        findings.add(`${file}:${tree.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${value}`);
      }
    } else if (ts.isCallExpression(node)) {
      if (/\b(?:join|resolve|basename)$/.test(node.expression.getText()) && node.arguments.length) {
        inspect(node.arguments.at(-1)!, allowed, seen);
      }
    } else if (ts.isConditionalExpression(node)) {
      inspect(node.whenTrue, allowed, seen);
      inspect(node.whenFalse, allowed, seen);
    }
  }

  function visit(node: ts.Node) {
    const nativeBoundary = file === "tests/workbench/native-boundary.test.ts";
    if (nativeBoundary && ts.isFunctionDeclaration(node) && node.name?.text === "laneCopy") {
      const name = node.parameters[1]?.initializer;
      if (name) inspect(name);
    }
    if (ts.isCallExpression(node) && node.arguments.length) {
      const callee = node.expression.getText();
      const name = callee.split(".").at(-1);
      const [first, second] = node.arguments;
      if (/^(spawn|realSpawn|spawnSync|spawnDetached|execFile|execFileSync|exec|execSync)$/.test(name ?? "") ||
        callee === "promisify(execFile)") inspect(first);
      if (name === "spawn" && ts.isObjectLiteralExpression(first)) {
        for (const prop of first.properties) {
          if (ts.isPropertyAssignment(prop) && prop.name.getText() === "exe") inspect(prop.initializer);
        }
      }
      if (name === "buildHarmlessExe") inspect(first);
      if (second && /^(copyExe|copyFileSync)$/.test(name ?? "")) {
        if (!(file === "tests/workbench/lane-launch.test.ts" && callee === "copyFileSync" &&
          first.getText() === "stock" && second.getText() === 'join(tools, "Workbench", "ArmaReforgerWorkbenchSteamDiag.exe")')) inspect(second);
      }
      if (file === "tests/utils/lane-images.test.ts" && (name === "exe" || name === "start")) inspect(first);
      if (nativeBoundary && name === "laneCopy" && second) inspect(second);
      if (nativeBoundary && name === "build" && ts.isArrayLiteralExpression(first)) {
        for (const build of first.elements) if (ts.isObjectLiteralExpression(build)) {
          for (const prop of build.properties) {
            if (ts.isPropertyAssignment(prop) && prop.name.getText() === "out") inspect(prop.initializer);
          }
        }
      }
      if (file === "tests/tools/game-start-lock.test.ts" && name === "inCase" && second) {
        const parent = node.parent;
        const allowed = gated.has(file) && second.getText() === '"ArmaReforgerSteam.exe"' && ts.isCallExpression(parent) &&
          parent.expression.getText() === 'it.skipIf(!/^[1-9]\\d*$/.test(process.env.EMCP_GRANTED_IMAGE_TESTS ?? ""))' &&
          parent.arguments[0]?.getText() === '"W2 locks, spawns, publishes and explicitly stops the held child"';
        inspect(second, allowed);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return [...findings];
}

function scanPs(file: string, source: string): string[] {
  const lines = source.split(/\r?\n/);
  const assignments = new Map(lines.flatMap((line, i) => {
    const m = line.match(/^\s*(\$\w+)\s*=\s*(.*)/);
    return m ? [[m[1].toLowerCase(), { text: m[2], i }] as const] : [];
  }));
  const gate = "if ($Case -like 'setup*' -and $env:EMCP_GRANTED_IMAGE_TESTS -notmatch '^[1-9][0-9]*$') {";
  const guardedSetup = gated.has(file) && file.endsWith("-native.fixture.ps1") &&
    lines[3] === gate && lines[4] === "    throw 'The native setup fixture requires EMCP_GRANTED_IMAGE_TESTS with a lock grant id.'";
  const findings = new Set<string>();
  function inspect(text: string, i: number, seen = new Set<string>()) {
    for (const token of text.matchAll(exeTokens)) {
      const image = token[1] ?? token[2];
      const allowed = guardedSetup && (text === '"$fixtureTools\\Workbench\\ArmaReforgerWorkbenchSteamDiag.exe"' ||
        text === "Join-Path $destination ('LaneW{0}Workbench.exe' -f 9)");
      if (matchingImage(image) && !allowed) findings.add(`${file}:${i + 1}: ${image}`);
    }
    for (const match of text.matchAll(/\$\w+/g)) {
      const name = match[0].toLowerCase();
      const assignment = assignments.get(name);
      if (!assignment || seen.has(name)) continue;
      seen.add(name);
      inspect(assignment.text, assignment.i, seen);
    }
  }
  for (const [i, line] of lines.entries()) {
    if (/^\s*#/.test(line)) continue;
    const operand = line.match(/(?:\bStart-Process\s+(?:-FilePath\s+)?|(?:^|[={@;(])\s*&\s+|-OutputAssembly\s+|\[Diagnostics\.Process(?:StartInfo)?\]::(?:Start|new)\(|\[LaneLaunch\+Image\]::new\(|\bCopy-Item\b|\bNew-Item\s+-ItemType\s+HardLink\s+)(.*)/i)?.[1]
      ?? line.match(/\[IO\.File\]::Copy\([^,]+,\s*(.*)/i)?.[1]
      ?? line.match(/^\s*\(?Join-Path \$PSHOME (.*)/i)?.[1];
    if (operand) inspect(operand, i);
    if (/\bInvoke-LaneSetup\s+-Lane\b/.test(line)) {
      if (!guardedSetup) findings.add(`${file}:${i + 1}: Invoke-LaneSetup generates a Workbench image without a grant gate`);
      inspect("$expectedImage", i);
    }
  }
  return [...findings];
}

function* fixtures(root: string, dir = "tests"): Generator<string> {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) yield* fixtures(root, path);
    else if (/\.(?:ts|ps1)$/.test(path) && path !== "tests/guards/standin-image-names.test.ts") yield path;
  }
}

it("uses harmless image names for spawned fixtures unless the case requires a grant", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const findings: string[] = [];
  for (const file of fixtures(root)) {
    const source = readFileSync(join(root, file), "utf8");
    findings.push(...(file.endsWith(".ts") ? scanTs : scanPs)(file, source));
  }
  expect(findings).toEqual([]);
});

it("finds the old game stand-in and mixed-case launch and alias names, but not placeholder writes", () => {
  const game = "tests/tools/game-start-lock.test.ts";
  expect(scanTs(game, '\nconst exe = copyExe(template, join(cwd, "ArmaReforgerSteam.exe"));')).toEqual([
    `${game}:2: ArmaReforgerSteam.exe`,
  ]);
  expect(scanTs(game, 'const exe = join(dir, "armareforgersteam.EXE");\nlock.spawn({ exe: exe });')).toHaveLength(1);
  expect(scanTs(game, 'writeFileSync(join(dir, "armareforgersteam.EXE"), "");')).toEqual([]);
  expect(scanPs("tests/example.ps1", "$exe = Join-Path $Root 'laneW3workbench.exe'\n& $exe")).toEqual([
    "tests/example.ps1:1: laneW3workbench.exe",
  ]);
});
