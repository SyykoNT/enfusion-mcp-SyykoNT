import { randomBytes } from "node:crypto";
import { isLossy, type Step } from "../dialogs/policy.js";
import type { ControlAction } from "./actions.js";
import type { ToggleState, UiNode } from "../watchdog/win-helper.js";

export interface Control {
  path: Step[];
  enabled: boolean | null;
  toggle?: ToggleState;
  patterns: string[];
  unique: boolean;
  lossy: boolean;
}

export const isUnread = (s: unknown) => typeof s !== "string" || isLossy(s);

const text = (s: unknown) => (typeof s === "string" ? s : "");

export function flatten(root: UiNode): Control[] {
  const out: Control[] = [];
  const walk = (parent: UiNode, above: Step[], unique: boolean, lossy: boolean) => {
    const key = (c: UiNode) => JSON.stringify([c.type, c.name, c.automationId]);
    const count = new Map<string, number>();
    for (const c of parent.children) count.set(key(c), (count.get(key(c)) ?? 0) + 1);
    for (const c of parent.children) {
      const path = [...above, { type: text(c.type), name: text(c.name), automationId: text(c.automationId) }];
      const control: Control = {
        path,
        enabled: typeof c.enabled === "boolean" ? c.enabled : null,
        toggle: c.toggle,
        patterns: c.patterns,
        unique: unique && count.get(key(c)) === 1,
        lossy: lossy || [c.type, c.name, c.automationId].some(isUnread),
      };
      out.push(control);
      walk(c, path, control.unique, control.lossy);
    }
  };
  walk(root, [], true, false);
  return out;
}

export const isTopMenuItem = (c: Control) => c.path.at(-1)?.type === "MenuItem" && c.path.at(-2)?.type === "MenuBar";

export const PATTERN: Record<Exclude<ControlAction, "menu">, string> = {
  invoke: "Invoke",
  toggle: "Toggle",
  set_text: "Value",
  expand: "ExpandCollapse",
  collapse: "ExpandCollapse",
  select: "SelectionItem",
};

export const hasRoute = (c: Control, action: ControlAction) => action !== "menu" && c.patterns.includes(PATTERN[action]) && (action !== "set_text" || c.path.at(-1)?.type === "Edit");

export const actionsOf = (c: Control): ControlAction[] => [
  ...(Object.keys(PATTERN) as ControlAction[]).filter((a) => hasRoute(c, a)),
  ...(isTopMenuItem(c) ? (["menu"] as const) : []),
];

export const ID_TTL_MS = 120_000;
const held = new Map<string, number>();

export const clearControlIds = () => held.clear();

export function holdControlId(now: number): string {
  const id = `ctl-${randomBytes(6).toString("hex")}`;
  held.set(id, now + ID_TTL_MS);
  return id;
}

export const controlIdHeld = (id: string, now: number) => now < (held.get(id) ?? -Infinity);
