import type { Config } from "./config.js";

export const SERVER_INSTRUCTIONS = [
  "enfusion-mcp-syykont: Arma Reforger (Enfusion) modding tools. Offline: API, components, wiki snapshot, KB, game data in .pak files, assets. Files: addon scaffolding, scripts, prefabs, configs, layouts, overrides. Live: Enfusion Workbench over its NET API at the configured NET API host and port (127.0.0.1:5775 by default). Processes: headless compile/pack, game client, dedicated server.",
  "Before live or process tools: Workbench may be shared with other users or agents. Check with the user (or a lock file the user names) before you launch, close, or edit in Workbench.",
  "wb_close and wb_launch act on the Workbench process, not on one project; never close a Workbench you did not start.",
  "A modal dialog in Workbench makes every live call time out. The MCP attaches a watcher to the Workbench on its port, whoever started it (unless ENFUSION_WB_AUTOWATCH=off); the watcher presses Ignore on the diag leak assert, and a timeout reply says what it did or what still blocks. If a dialog still blocks, ask the user to check Workbench and answer it.",
  "The watcher answers \"Script Authorization Required\" by ENFUSION_SCRIPT_AUTH; a dialog that asks to run a program is left open in the default mode; answer it with wb_watch answer, following the rules in that tool's description.",
  "A timed-out mutation may still run later: check the state before repeating it.",
  "Never type {GUID}paths from memory; get them from asset_search, game_read or the project files.",
  "The wiki is an offline snapshot; for API facts prefer api_search and the local Workbench API docs.",
  "Ask the user before downloads (server install), deletions, or anything published.",
].join("\n");

const COALITION_OFF =
  "COALITION mission-making tools are off. If the user asks to enable them, set ENFUSION_COALITION_TOOLS=on in this server's env in the MCP config and restart the server.";

const PROFILE_LIST =
  "This session has a profile: only the tools on the profile tool list are registered. Other tools named here need a stdio session.";

export const serverInstructions = (config: Config) =>
  [SERVER_INSTRUCTIONS, config.profile !== undefined ? PROFILE_LIST : config.coalitionTools ? "" : COALITION_OFF].filter(Boolean).join("\n");
