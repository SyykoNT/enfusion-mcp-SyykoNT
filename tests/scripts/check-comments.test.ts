import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error
import { codeFiles, comments, strip } from "../../scripts/check-comments.mjs";

describe("check-comments", () => {
  it("finds no comment in the repo's code", () => {
    const found = (codeFiles() as string[]).flatMap((path) => (comments(path, readFileSync(path, "utf8")) as number[][]).map(([from]) => `${path} at ${from}`));
    expect(found).toEqual([]);
  });

  it("removes comments and keeps strings, templates, regexes and directives", () => {
    const code = ["/** doc */", "// @ts-expect-error", "const a = \"// no\"; // yes", "const b = `// no ${1 /* yes */}`;", "", "// yes", "", "const c = /\\/\\/ no/;", ""].join("\n");
    expect(strip("x.ts", code)).toBe(["// @ts-expect-error", "const a = \"// no\";", "const b = `// no ${1}`;", "", "const c = /\\/\\/ no/;", ""].join("\n"));
    expect(strip("x.c", "string s = \"// no\"; // yes\n/* yes */\nint i;\n")).toBe("string s = \"// no\";\nint i;\n");
    expect(strip("x.ps1", "#requires -Version 5.1\n# yes\n$a = '# no'\n")).toBe("#requires -Version 5.1\n$a = '# no'\n");
  });
});
