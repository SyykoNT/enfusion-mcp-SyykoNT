export interface GMOverride {
  signature: string;
  superCall?: boolean;
  body: string[];
}

export interface GamemodeFeature {
  id: string;
  name: string;
  description: string;
  category: string;
  attributes?: string[];
  getters?: string[];
  methods?: string[];
  overrides?: GMOverride[];
  helperClasses?: string[];
  companionClasses?: string[];
  notes?: string[];
}

export interface ComposeOptions {
  targetClass?: string;
  description?: string;
}

export interface ComposedGamemode {
  code: string;
  notes: string[];
}

const IND = "    ";

function indentBlock(text: string, pad: string): string {
  return text
    .split("\n")
    .map((line) => (line.trim().length === 0 ? "" : pad + line))
    .join("\n");
}

function methodName(signature: string): string {
  const match = signature.match(/(\w+)\s*\(/);
  return match ? match[1] : signature;
}

function paramNames(signature: string): string {
  const match = signature.match(/\(([^)]*)\)/);
  if (!match || !match[1].trim()) return "";
  return match[1]
    .split(",")
    .map((p) => {
      const withoutDefault = p.split("=")[0].trim();
      const parts = withoutDefault.split(/\s+/);
      return parts[parts.length - 1];
    })
    .join(", ");
}

function dedupe(blocks: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of blocks) {
    const key = b.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}

interface MergedOverride {
  signature: string;
  superCall: boolean;
  contributions: { feature: string; body: string[] }[];
}

export function composeGamemode(
  features: GamemodeFeature[],
  opts: ComposeOptions = {}
): ComposedGamemode {
  const targetClass = opts.targetClass ?? "SCR_GameModeCampaign";
  const lines: string[] = [];

  if (opts.description) for (const line of opts.description.split(/\r\n|\r|\n/)) lines.push(`// ${line}`);
  lines.push(`// Modded ${targetClass} scaffold, features: ${features.map((f) => f.id).join(", ")}`);
  lines.push("// Generated from cookbook-verified gamemode patterns. Review before shipping.");
  lines.push("");

  const helpers = dedupe(features.flatMap((f) => f.helperClasses ?? []));
  for (const h of helpers) {
    lines.push(h.trimEnd());
    lines.push("");
  }

  const mergedMap = new Map<string, MergedOverride>();
  for (const f of features) {
    for (const ov of f.overrides ?? []) {
      let m = mergedMap.get(ov.signature);
      if (!m) {
        m = { signature: ov.signature, superCall: true, contributions: [] };
        mergedMap.set(ov.signature, m);
      }
      if (ov.superCall === false) m.superCall = false;
      m.contributions.push({ feature: f.name, body: ov.body });
    }
  }

  lines.push(`modded class ${targetClass}`);
  lines.push("{");

  const bodyParts: string[] = [];

  for (const f of features) {
    const hasMembers = (f.attributes?.length ?? 0) > 0 || (f.getters?.length ?? 0) > 0;
    if (!hasMembers) continue;
    const section: string[] = [];
    section.push(`${IND}// ===== Feature: ${f.name} =====`);
    for (const attr of f.attributes ?? []) {
      section.push(indentBlock(attr.trimEnd(), IND));
    }
    if ((f.attributes?.length ?? 0) > 0 && (f.getters?.length ?? 0) > 0) section.push("");
    for (const g of f.getters ?? []) {
      section.push(`${IND}${g.trim()}`);
    }
    bodyParts.push(section.join("\n"));
  }

  const methods = features.flatMap((f) => f.methods ?? []);
  if (methods.length > 0) {
    const section: string[] = [`${IND}// ----- Helper methods -----`];
    for (const m of methods) {
      section.push(indentBlock(m.trimEnd(), IND));
      section.push("");
    }
    bodyParts.push(section.join("\n").trimEnd());
  }

  if (mergedMap.size > 0) {
    const section: string[] = [`${IND}// ----- Overrides -----`];
    for (const m of mergedMap.values()) {
      section.push(`${IND}override ${m.signature}`);
      section.push(`${IND}{`);
      if (m.superCall) {
        section.push(`${IND}${IND}super.${methodName(m.signature)}(${paramNames(m.signature)});`);
      }
      for (const c of m.contributions) {
        if (m.contributions.length > 1) section.push(`${IND}${IND}// --- ${c.feature} ---`);
        for (const bl of c.body) {
          section.push(bl.trim().length === 0 ? "" : `${IND}${IND}${bl}`);
        }
      }
      section.push(`${IND}}`);
      section.push("");
    }
    bodyParts.push(section.join("\n").trimEnd());
  }

  lines.push(bodyParts.join("\n\n"));
  lines.push("}");

  const companions = dedupe(features.flatMap((f) => f.companionClasses ?? []));
  for (const c of companions) {
    lines.push("");
    lines.push(c.trimEnd());
  }

  lines.push("");

  const notes = features.flatMap((f) => (f.notes ?? []).map((n) => `[${f.id}] ${n}`));

  return { code: lines.join("\n"), notes };
}
