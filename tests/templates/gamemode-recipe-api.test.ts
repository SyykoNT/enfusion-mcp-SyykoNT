import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { composeGamemode, type GamemodeFeature } from "../../src/templates/gamemode-recipe.js";

type Method = { name: string };
type Cls = { name: string; parents?: string[]; methods?: Method[]; protectedMethods?: Method[]; staticMethods?: Method[] };
const classes = new Map<string, Cls>();
for (const f of ["data/api/enfusion-classes.json", "data/api/arma-classes.json"]) {
  const d = JSON.parse(readFileSync(f, "utf-8"));
  for (const c of (Array.isArray(d) ? d : Object.values(d.classes ?? d)) as Cls[]) if (!classes.has(c.name)) classes.set(c.name, c);
}
const lookup = (cls: string, name: string): "static" | "instance" | undefined => {
  for (let c = classes.get(cls), n = 0; c && n < 30; c = classes.get(c.parents?.[0] ?? ""), n++) {
    if (c.staticMethods?.some((m) => m.name === name)) return "static";
    if ([...(c.methods ?? []), ...(c.protectedMethods ?? [])].some((m) => m.name === name)) return "instance";
  }
  return undefined;
};

const dir = "data/recipes/gamemode";
const features = readdirSync(dir).map((f) => JSON.parse(readFileSync(join(dir, f), "utf-8")) as GamemodeFeature);

describe("gamemode recipes against the bundled API index", () => {
  it.each(features.map((f) => [f.id, f] as const))("%s calls only methods the game has, static ones statically", (_id, feature) => {
    const code = composeGamemode([feature]).code;
    const own = new Set([...code.matchAll(/^\s*class\s+(\w+)/gm)].map((m) => m[1]));
    const vars = new Map([...code.matchAll(/\b([A-Z]\w+)\s+(\w+)\s*(?:=|;|:)/g)].map((m) => [m[2], m[1]]));
    const problems: string[] = [];
    for (const [, recv, name] of code.matchAll(/\b(\w+)\.(\w+)\s*\(/g)) {
      if (own.has(recv) || name === "Cast") continue;
      if (classes.has(recv)) {
        if (lookup(recv, name) !== "static") problems.push(`${recv}.${name} is not a static method`);
        continue;
      }
      const type = vars.get(recv);
      if (type && classes.has(type) && name !== "FindComponent" && !lookup(type, name)) problems.push(`${type}.${name} does not exist`);
    }
    const defined = new Set([...code.matchAll(/\b\w+(?:<[\w<>, ]+>)?\s+(\w+)\s*\(/g)].map((m) => m[1]));
    for (const [, name] of code.matchAll(/(?<![.\w])([A-Z]\w*)\s*\(/g)) {
      if (!defined.has(name) && !classes.has(name) && name !== "GetGame" && !lookup("SCR_GameModeCampaign", name)) problems.push(`${name} is not defined`);
    }
    for (const [, cls, body] of code.matchAll(/^modded class (\w+)\s*\{([\s\S]*?)^\}/gm)) {
      for (const [, name] of body.matchAll(/^\s+(?:(?:protected|private|static)\s+)*(?!override\b)\w+\s+(\w+)\s*\([^)]*\)\s*$/gm)) {
        if (lookup(cls, name)) problems.push(`${cls}.${name} is declared again without override`);
      }
    }
    expect(problems).toEqual([]);
  });
});
