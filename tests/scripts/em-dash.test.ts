import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dash = String.fromCharCode(0x2014);
const escaped = /\\u\{?0*2014\}?/i;

it("no tool text, description or prompt in src or the handler scripts has an em dash", () => {
  const hits = ["src", "mod"].flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[])
      .filter((f) => /\.(ts|c)$/.test(f))
      .flatMap((f) => readFileSync(join(root, dir, f), "utf8").split("\n")
        .map((line, i) => [`${dir}/${f.replaceAll("\\", "/")}:${i + 1}`, line] as const)
        .filter(([, line]) => line.includes(dash) || escaped.test(line.replace(/\/\[(?:\\.|[^\]\\])*\]/g, "")))
        .map(([at]) => at)));
  expect(hits).toEqual([]);
});
