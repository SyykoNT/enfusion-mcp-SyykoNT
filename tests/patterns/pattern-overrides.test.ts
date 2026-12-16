import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { PatternLibrary } from "../../src/patterns/loader.js";
import { generateScript, type ScriptType } from "../../src/templates/script.js";

type Cls = { name: string; parents?: string[]; methods?: { name: string }[]; protectedMethods?: { name: string }[]; staticMethods?: { name: string }[] };
const classes = new Map<string, Cls>();
for (const f of ["data/api/enfusion-classes.json", "data/api/arma-classes.json"]) {
  const d = JSON.parse(readFileSync(f, "utf-8"));
  for (const c of (Array.isArray(d) ? d : Object.values(d.classes ?? d)) as Cls[]) if (!classes.has(c.name)) classes.set(c.name, c);
}
const inherited = (name: string) => {
  const names = new Set<string>();
  for (let c = classes.get(name), seen = 0; c && seen < 20; c = classes.get(c.parents?.[0] ?? ""), seen++) {
    for (const m of [...(c.methods ?? []), ...(c.protectedMethods ?? []), ...(c.staticMethods ?? [])]) names.add(m.name);
  }
  return names;
};

describe("weapon-reskin pattern", () => {
  it("overrides only methods SCR_WeaponAttachmentsStorageComponent declares in the game scripts", () => {
    const declared = ["ShouldHideInVicinity", "CanStoreItem", "OnAddedToSlot", "OnRemovedFromSlot"];
    const s = new PatternLibrary("data/patterns").get("weapon-reskin")!.scripts[0];
    for (const m of s.methods) expect(declared).toContain(/(\w+)\s*\(/.exec(m)![1]);
  });
});

describe("component patterns", () => {
  const lib = new PatternLibrary("data/patterns");
  it.each(lib.list())("%s declares override only for methods of the parent hierarchy", (key) => {
    for (const s of lib.get(key)!.scripts.filter((s) => s.scriptType === "component")) {
      const code = generateScript({ className: "RT_X", scriptType: s.scriptType as ScriptType, parentClass: s.parentClass || undefined, methods: s.methods.length ? s.methods : undefined, newMethods: s.newMethods });
      const known = inherited(s.parentClass || "ScriptComponent");
      for (const [, name] of code.matchAll(/^\s*override\s+[\w<>,\s]+?\s(\w+)\s*\(/gm)) expect(known, `${key}: ${name}`).toContain(name);
      for (const m of [...s.methods, ...(s.newMethods ?? [])]) expect(code).toContain(m);
      for (const m of (s.newMethods ?? []).filter((m) => !/^void\s/.test(m))) expect(code.split(m)[1].split("\n  }")[0], `${key}: ${m}`).toMatch(/\n\s+return [^;]+;/);
    }
  });
});
