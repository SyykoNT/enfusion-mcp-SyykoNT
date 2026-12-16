import { WorkbenchError } from "../workbench/client.js";

export const ARRAY_ACTIONS = ["listArrayItems", "addArrayItem", "removeArrayItem", "setArray"];

const SHOWN_ITEMS = 50;
const SEGMENT = /^[A-Za-z_]\w*(?:\[(0|[1-9]\d*)\])?$/;
const MAX_INDEX = 1_000_000;

export function propertyPathError(path: string, label = "propertyPath", separator: "." | "/" = "."): string | undefined {
  if (!path) return undefined;
  const bad = path.split(separator).find((s) => {
    if (separator === "/" && !s) return false;
    if (separator === "/" && s.startsWith("@")) return !/^@[A-Za-z_]\w*$/.test(s);
    const m = SEGMENT.exec(s);
    return !m || Number(m[1] ?? 0) > MAX_INDEX;
  });
  return bad === undefined ? undefined : `Bad segment "${bad}" in ${label} "${path}": use name or name[index], index 0 to ${MAX_INDEX}.`;
}

export function arrayInputError(a: { action: string; propertyPath?: string; propertyKey?: string; value?: string; memberIndex?: number }): string | undefined {
  if (!/^[A-Za-z_]\w*$/.test(a.propertyKey ?? "")) return "`propertyKey` must be one array property name.";
  const pathError = propertyPathError(a.propertyPath ?? "");
  if (pathError) return pathError;
  if (a.memberIndex !== undefined && (!Number.isInteger(a.memberIndex) || a.memberIndex < -1 || a.memberIndex > MAX_INDEX)) return "`memberIndex` must be a whole number from -1 to 1000000.";
  if (a.action === "setArray" || (a.action === "addArrayItem" && a.value?.trimStart().startsWith('"'))) {
    try {
      const parsed: unknown = a.value === undefined ? undefined : JSON.parse(a.value);
      if (a.action === "setArray" && !Array.isArray(parsed)) return "`value` for setArray must be a JSON array, e.g. [\"a\",\"b\"] or [[0,1,0]].";
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (item === "") return "An empty string item cannot be written reliably. Nothing was changed.";
        if (typeof item === "string" && item.includes(",")) return `Item '${item}' is not accepted: the engine text form cannot carry a comma. Nothing was changed.`;
      }
    } catch (e) {
      return `\`value\` for ${a.action} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (a.action === "addArrayItem" && !a.value?.trim()) return "`value` is required for addArrayItem (the item as JSON, or the class name for an object array).";
  return undefined;
}

export function arrayWireValue(action: string, value = ""): string {
  if ((action !== "setArray" && action !== "addArrayItem") || !value.includes("\\")) return value;
  return value.replace(/"(?:[^"\\]|\\.)*"/g, token => JSON.stringify(JSON.parse(token)));
}

const TITLES: Record<string, string> = {
  listArrayItems: "Array Items",
  addArrayItem: "Array Item Added",
  removeArrayItem: "Array Item Removed",
  setArray: "Array Set",
};

export function formatArrayReply(action: string, target: string, key: string, r: Record<string, unknown>): string | undefined {
  const items = r.items === undefined && r.countAfter === 0 ? [] : r.items;
  if (typeof r.arrayType !== "string" || !Array.isArray(items) || typeof r.countBefore !== "number" || typeof r.countAfter !== "number") return undefined;
  const lines = [`**${TITLES[action]}**\n`, `- **Target:** ${target}`, `- **Key:** ${key}`, `- **Type:** ${r.arrayType}`];
  if (action !== "listArrayItems") {
    if (typeof r.index === "number" && r.index >= 0) lines.push(`- **Index:** ${r.index}`);
    if (action !== "setArray") lines.push(`- **Item (as stored):** ${String(r.item ?? "")}`);
    lines.push(`- **Count:** ${r.countBefore} -> ${r.countAfter}`);
  }
  const shown = items.slice(0, SHOWN_ITEMS).map((v, i) => `${i}: ${String(v)}`);
  lines.push(`- **${action === "listArrayItems" ? "Items" : "Array as read back"}** (${items.length}${items.length > SHOWN_ITEMS ? `, first ${SHOWN_ITEMS} shown` : ""}):`);
  lines.push(...(shown.length ? shown.map((s) => `  - ${s}`) : ["  - (empty)"]));
  if (r.arrayType === "float array" || r.arrayType === "vector array") lines.push("\n*Floats are shown at the precision the engine stores (about 4 significant digits).*");
  return lines.join("\n");
}

export const NO_READBACK =
  "The handler sent no read-back (the Workbench handlers predate array edits), so nothing can be confirmed. List the array before retrying, and reinstall the handlers with wb_handlers.";

export function arrayWriteNote(action: string, e: unknown): string {
  if (action === "listArrayItems" || !(e instanceof WorkbenchError) || (e.code !== "TIMEOUT" && e.code !== "PROTOCOL_ERROR")) return "";
  return "\nThe write may still run; list the array before retrying.";
}
