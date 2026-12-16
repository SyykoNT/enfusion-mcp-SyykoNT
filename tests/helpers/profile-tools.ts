export const PINNED_WITHOUT_WRITE_ROOTS = [
  "addon_deps", "api_search", "asset_search", "component_search", "game_browse", "game_read", "log_read", "log_sessions",
  "log_watch", "resource_resolve", "script_errors", "wb_close", "wb_diagnose", "wb_knowledge", "wb_launch", "wiki_read", "wiki_search", "workshop_lookup",
];
export const PINNED_PROFILE_WRITERS = ["config_create", "gamemode_scaffold", "layout_create", "layout_recipe", "menu_create", "scenario_create_conflict", "script_create", "server_config"];
export const PINNED_PROFILE_TOOLS = [...PINNED_WITHOUT_WRITE_ROOTS, ...PINNED_PROFILE_WRITERS].sort();
