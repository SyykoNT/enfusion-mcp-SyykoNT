import type { Layer } from "../pak/stack.js";

export type LobbyEnums = Map<string, Map<string, number>>;

const ENUM = /\b(modded\s+)?enum\s+(\w+)\s*(?::\s*\w+\s*)?\{([^}]*)\}/g;

export function loadLobbyEnums(copies: Pick<Layer, "list" | "read">[]): LobbyEnums {
  const found: { modded: boolean; name: string; body: string }[] = [];
  for (const copy of copies) {
    for (const path of copy.list("Scripts/Game")) {
      if (!path.endsWith(".c")) continue;
      const text = (copy.read(path)?.toString("utf-8") ?? "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      for (const m of text.matchAll(ENUM)) found.push({ modded: !!m[1], name: m[2], body: m[3] });
    }
  }

  const enums: LobbyEnums = new Map();
  for (const e of [...found.filter((f) => !f.modded), ...found.filter((f) => f.modded)]) {
    const members = enums.get(e.name) ?? new Map<string, number>();
    enums.set(e.name, members);
    let next = members.size ? Math.max(...members.values()) + 1 : 0;
    for (const part of e.body.split(",")) {
      const [name, expr] = part.split("=").map((s) => s.trim());
      if (!/^\w+$/.test(name ?? "")) continue;
      const value = expr !== undefined && Number.isFinite(Number(expr)) ? Number(expr) : next;
      members.set(name, value);
      next = value + 1;
    }
  }
  return enums;
}

export function enumDefault(enums: LobbyEnums, name: string): string | undefined {
  for (const [member, value] of enums.get(name) ?? []) if (value === 0) return member;
  return undefined;
}
