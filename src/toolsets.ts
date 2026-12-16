import { TOOL_TABLE } from "./http/allowlist.js";

const sorted = (names: string[]) => Object.freeze(names.sort());
const core = sorted([
  "api_search", "asset_search", "component_search", "env_check", "game_browse", "game_read",
  "log_read", "log_sessions", "log_watch", "mod", "prefab", "project", "resource_resolve",
  "script_check", "script_create", "script_errors", "wb_cleanup", "wb_close", "wb_connect",
  "wb_diagnose", "wb_dialog_action", "wb_dialogs", "wb_knowledge", "wb_launch", "wb_open_resource",
  "wb_play", "wb_reload", "wb_save", "wb_state", "wb_stop", "wb_watch", "wiki_read", "wiki_search",
]);
const modding = sorted([
  ...core, "addon_deps", "addon_git_guard", "animation_graph", "building_setup", "capture_screenshot",
  "capture_viewport", "config_create", "config_override", "economy", "game_duplicate", "gamemode_scaffold",
  "layer_edit", "layout_create", "layout_recipe", "menu_create", "pak_extract", "pak_search_text", "release_audit",
  "wb_clipboard", "wb_component", "wb_entity_create", "wb_entity_delete", "wb_entity_duplicate",
  "wb_entity_inspect", "wb_entity_list", "wb_entity_modify", "wb_entity_select", "wb_execute_action",
  "wb_handlers", "wb_layers", "wb_layout_preview", "wb_localization", "wb_prefabs", "wb_projects",
  "wb_read_props", "wb_resources", "wb_script_editor", "wb_texture_import", "wb_undo_redo", "wb_validate",
  "workshop_info",
]);
const missions = sorted([
  ...core, "addon_deps", "capture_screenshot", "capture_viewport", "config_create", "game", "game_duplicate",
  "layer_edit", "mission_server", "pak_search_text", "scenario_create", "scenario_create_conflict", "server", "server_config",
  "wb_component", "wb_entity_create", "wb_entity_delete", "wb_entity_duplicate", "wb_entity_inspect",
  "wb_entity_list", "wb_entity_modify", "wb_entity_select", "wb_layers", "wb_prefabs", "wb_read_props",
  "wb_terrain", "wb_undo_redo",
]);
const coalition = sorted([
  ...missions, "coalition_doctor", "coalition_pr_synopsis", "gearscript_inspect", "mission_border", "mission_git", "mission_inspect", "mission_names",
  "mission_pr_draft", "mission_preflight", "mission_qa_lint", "mission_test_addon", "mission_validate", "server_params",
]);

export const TOOLSETS = Object.freeze({ core, modding, missions, coalition });
export interface Toolset {
  name: "all" | keyof typeof TOOLSETS;
  tools?: ReadonlySet<string>;
}

const KNOWN = new Map(TOOL_TABLE.map(({ name }) => [name.toLowerCase(), name]));

function validate(env: NodeJS.ProcessEnv): Toolset | string {
  const name = (env.ENFUSION_TOOLSET?.trim().toLowerCase() || "all") as Toolset["name"];
  if (name !== "all" && !Object.hasOwn(TOOLSETS, name)) {
    return "ENFUSION_TOOLSET is not all, core, modding, missions or coalition. The server did not start: fix ENFUSION_TOOLSET in this server's MCP config and restart it.";
  }
  let tools = name === "all" ? undefined : new Set(TOOLSETS[name]);
  for (const [i, raw] of (env.ENFUSION_TOOLS ?? "").split(",").entries()) {
    const entry = raw.trim();
    if (!entry) continue;
    const sign = entry[0];
    const tool = KNOWN.get(entry.slice(1).toLowerCase());
    if ((sign !== "+" && sign !== "-") || tool === undefined) {
      return `ENFUSION_TOOLS entry ${i + 1} is not +name or -name of a known tool. The server did not start: fix that entry in this server's MCP config and restart it.`;
    }
    tools ??= new Set(KNOWN.values());
    if (sign === "+") tools.add(tool);
    else tools.delete(tool);
  }
  return { name, tools };
}

export function resolveToolset(env: NodeJS.ProcessEnv = process.env): Toolset {
  const result = validate(env);
  if (typeof result === "string") throw new Error(result);
  return result;
}

export function toolsetsRefusal(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const result = validate(env);
  return typeof result === "string" ? result : undefined;
}
