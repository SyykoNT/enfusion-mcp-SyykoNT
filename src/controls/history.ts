import { namesDialog } from "../workbench/client.js";
import { isModal } from "../dialogs/model.js";
import { listenerImage, type ControlsDeps } from "../tools/wb-controls.js";
import type { UiNode } from "../watchdog/win-helper.js";

export type Tri = boolean | "unknown";
export interface HistoryStatus {
  canUndo: Tri;
  canRedo: Tri;
  source: string;
  why?: string;
  refused?: true;
  worldRefused?: true;
  dialog?: true;
}
type Run = { pid: number; created: number };
export type HistoryDeps = ControlsDeps & {
  profile?: string;
  authorize?: (run: Run) => string | undefined;
  world: (to: Run) => Promise<{ info: Record<string, unknown> } | { error: string; refused?: true }>;
};

export const HISTORY_SOURCE = "World Editor toolbar (UI Automation, read only)";
const TOOLBAR_ID = "Arma4WorkbenchApp.worldEditorMain.toolBar";
const DEPTH = 2;
const NODES = 200;

const unknown = (why: string): HistoryStatus => ({ canUndo: "unknown", canRedo: "unknown", source: HISTORY_SOURCE, why });

async function read(port: number, deps: HistoryDeps, bookedRead: boolean): Promise<HistoryStatus> {
  const own = await deps.ownership(port, { profile: deps.profile });
  if (own.state === "none") return unknown(`no Workbench on port ${port}`);
  if (own.state !== "owned") return { ...unknown(`the Workbench on port ${port} is not owned by this MCP for this profile`), refused: true };
  const { pid } = own;
  const created = own.proc?.created;
  if (own.listeners || pid === undefined || !Number.isFinite(created)) return unknown(`the process on port ${port} is not verified`);
  const run = { pid, created: created! };
  const why = deps.authorize?.(run);
  if (why !== undefined) return { ...unknown(why), refused: true };
  if (!("image" in await listenerImage(pid, created!, deps))) return unknown(`the process on port ${port} is not a configured Workbench`);

  const list = await (bookedRead ? deps.helper.windows(pid, false, created, true, "booked-read") : deps.helper.windows(pid, false, created, true));
  if ("unavailable" in list) return unknown("the window list is unavailable");
  const qt = (cls: string) => /^Qt\w*QWindow/.test(cls);
  if (list.wins.some((w) => w.visible && ((qt(w.cls) && w.enabled === false) || isModal(w, list.wins)))) return { ...unknown("a dialog is open"), dialog: true };
  if (list.wins.some((w) => w.unread)) return unknown("a window could not be read");
  if (list.wins.some((w) => w.visible && !w.cls)) return unknown("a window's class is unreadable");
  const found: UiNode[][] = [];
  let cut: string | undefined;
  for (const win of list.wins.filter((w) => w.visible && qt(w.cls))) {
    const tree = await deps.helper.tree(pid, win.hwnd, DEPTH, NODES, deps.images, created);
    if ("unavailable" in tree) return unknown("a window's tree is unavailable");
    if (tree.incomplete !== false) cut = "a window's tree was not read in full";
    if (tree.foreign) cut = "a window's tree holds an element of another or an unread process";
    if (typeof tree.root.type !== "string" || !tree.root.type) cut = "a window's root type is unreadable";
    if (tree.root.type !== "Window") continue;
    const bars = tree.root.children.filter((c) => c.type === "ToolBar" && c.automationId === TOOLBAR_ID);
    if (bars.length) found.push(bars);
  }

  const world = await deps.world(run).catch((e: unknown) => ({ error: "failed", dialog: namesDialog(e) }));
  if ("dialog" in world && world.dialog) return { ...unknown("a dialog is open"), dialog: true };
  if ("error" in world) return "refused" in world && world.refused
    ? { ...unknown(world.error), refused: true, worldRefused: true }
    : unknown("the open world could not be read");
  const { gameMode, prefabEditMode, worldPath } = world.info;
  if (typeof gameMode !== "boolean" || typeof prefabEditMode !== "boolean" || typeof worldPath !== "string") return unknown("the open world's state was not read in full");
  if (gameMode) return unknown("Play mode");
  if (prefabEditMode) return unknown("prefab edit mode: the toolbar history is not verified there");

  if (cut) return unknown(cut);
  if (!found.length) return unknown(worldPath ? "the World Editor toolbar was not found" : "no world open");
  if (found.length > 1) return unknown("more than one window holds the World Editor toolbar");
  const [bars] = found;
  if (bars.length > 1) return unknown("more than one World Editor toolbar");

  const whys: string[] = [];
  const value = (name: "Undo" | "Redo"): Tri => {
    const buttons = bars[0].children.filter((c) => c.type === "Button" && c.name === name);
    if (buttons.length === 1 && typeof buttons[0].enabled === "boolean") return buttons[0].enabled;
    whys.push(buttons.length === 1 ? `the ${name} button's enabled state is unreadable` : `${buttons.length ? "more than one" : "no"} ${name} button on the toolbar`);
    return "unknown";
  };
  const canUndo = value("Undo");
  const canRedo = value("Redo");
  return { canUndo, canRedo, source: HISTORY_SOURCE, ...(whys.length ? { why: whys.join("; ") } : {}) };
}

export const readHistory = (port: number, deps: HistoryDeps, bookedRead = false): Promise<HistoryStatus> => read(port, deps, bookedRead).catch(() => unknown("the read failed"));
