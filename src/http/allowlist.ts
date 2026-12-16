import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../config.js";
import { isLiftedLane, laneActingRefusal, laneFileRefusal, profileLaneCloseRefusal } from "../utils/lane-acting.js";

export type LaneClass = "none" | "read" | "acting" | "lifted";

export type LiftedWrites = "net only" | "writes files" | "own check";

const ARRAY_WRITES = ["addArrayItem", "removeArrayItem", "setArray"];
const WRITING_ACTIONS = new Map([
  ["wb_entity_modify", ARRAY_WRITES],
  ["wb_prefabs", ["createTemplate", "createChild", "setValue", "save", ...ARRAY_WRITES]],
  ["wb_resources", ["register", "rebuild", "createWorld"]],
]);

const NEW_FILE = "reply text; creates one new file under writeRoots";
const NEW_MENU = "reply text; reads the menu preset override and creates a script and layout under writeRoots";
const NEW_SCENARIO = "reply text; reads parent world data and creates mission, world, metadata and layer files under writeRoots";

export interface ToolClass {
  name: string;
  lane: LaneClass;
  writes?: LiftedWrites;
  profile?: string;
}

export const TOOL_TABLE: readonly Readonly<ToolClass>[] = Object.freeze(
  (
    [
      ["addon_deps", "none", "reply text; reads addon, game and Workshop files and Workbench logs"],
      ["addon_git_guard", "acting"],
      ["animation_graph", "acting"],
      ["api_search", "none", "reply text; reads the bundled API index"],
      ["asset_search", "none", "reply text; reads game and addon files and paks"],
      ["audio_inspect", "none"],
      ["building_setup", "acting"],
      ["capture_screenshot", "read"],
      ["capture_sequence", "read"],
      ["capture_viewport", "acting"],
      ["capture_windows", "read"],
      ["coalition_doctor", "none"],
      ["coalition_pr_synopsis", "none"],
      ["component_search", "none", "reply text; reads the bundled API index"],
      ["config_create", "acting", NEW_FILE],
      ["config_override", "acting"],
      ["economy", "acting"],
      ["env_check", "read"],
      ["game", "lifted: own check"],
      ["game_browse", "none", "reply text; reads game files and paks"],
      ["game_duplicate", "lifted: writes files"],
      ["game_read", "none", "reply text; reads game and addon files and paks"],
      ["gamemode_scaffold", "acting", NEW_FILE],
      ["gearscript_inspect", "none"],
      ["layer_edit", "acting"],
      ["layout_create", "acting", NEW_FILE],
      ["layout_recipe", "acting", NEW_FILE],
      ["log_read", "read", "reply text; reads .log files under the log roots, in a worker thread"],
      ["log_sessions", "none", "reply text; lists log folders under the log roots"],
      ["log_watch", "read", "reply text; reads .log files under the log roots until a match or the timeout"],
      ["menu_create", "acting", NEW_MENU],
      ["mission_border", "none"],
      ["mission_git", "acting"],
      ["mission_inspect", "none"],
      ["mission_names", "none"],
      ["mission_pr_draft", "acting"],
      ["mission_preflight", "lifted: own check"],
      ["mission_qa_lint", "none"],
      ["mission_server", "lifted: own check"],
      ["mission_test_addon", "acting"],
      ["mission_validate", "none"],
      ["mod", "acting"],
      ["pak_extract", "lifted: own check"],
      ["pak_search_text", "none"],
      ["prefab", "acting"],
      ["project", "acting"],
      ["release_audit", "none"],
      ["resource_resolve", "none", "reply text; reads game and addon files and paks"],
      ["runtime_call", "lifted: own check"],
      ["runtime_inspect", "lifted: own check"],
      ["scenario_create", "lifted: net only"],
      ["scenario_create_conflict", "acting", NEW_SCENARIO],
      ["script_check", "lifted: own check"],
      ["script_create", "acting", NEW_FILE],
      ["script_errors", "read", "reply text; reads .log files"],
      ["server", "lifted: own check"],
      ["server_config", "acting", NEW_FILE],
      ["server_params", "none"],
      ["wb_cleanup", "acting"],
      ["wb_clipboard", "lifted: net only"],
      ["wb_close", "lifted: own check", "reply text; W2 to W9 allow stdio close only; profiles on W1 or with no lane close only a run recorded for the profile and lane with the matching booking proof; never saves under a profile"],
      ["wb_component", "lifted: net only"],
      ["wb_connect", "read"],
      ["wb_control_action", "acting"],
      ["wb_controls", "read"],
      ["wb_diag_menu", "acting"],
      ["wb_diagnose", "read", "reply text from files and a NET API ping; no process probes"],
      ["wb_dialog_action", "acting"],
      ["wb_dialogs", "read"],
      ["wb_entity_create", "lifted: net only"],
      ["wb_entity_delete", "lifted: net only"],
      ["wb_entity_duplicate", "lifted: writes files"],
      ["wb_entity_inspect", "lifted: net only"],
      ["wb_entity_list", "lifted: net only"],
      ["wb_entity_modify", "lifted: net only"],
      ["wb_entity_select", "lifted: net only"],
      ["wb_execute_action", "lifted: writes files"],
      ["wb_handlers", "acting"],
      ["wb_knowledge", "none", "reply text; reads the bundled knowledge base"],
      ["wb_launch", "lifted: own check", "reply text; starts only the profile's lane Workbench on its own project, writes a launch record, and watches an accepted W1 start"],
      ["wb_layers", "lifted: net only"],
      ["wb_layout_preview", "acting"],
      ["wb_localization", "lifted: net only"],
      ["wb_native_probe", "read"],
      ["wb_open_resource", "lifted: net only"],
      ["wb_play", "lifted: net only"],
      ["wb_play_test", "lifted: own check"],
      ["wb_prefabs", "lifted: writes files"],
      ["wb_projects", "lifted: net only"],
      ["wb_read_props", "lifted: net only"],
      ["wb_reload", "lifted: net only"],
      ["wb_resources", "lifted: writes files"],
      ["wb_save", "lifted: writes files"],
      ["wb_script_editor", "lifted: net only"],
      ["wb_state", "read"],
      ["wb_stop", "lifted: net only"],
      ["wb_terrain", "lifted: net only"],
      ["wb_texture_import", "lifted: writes files"],
      ["wb_undo_redo", "lifted: net only"],
      ["wb_validate", "lifted: net only"],
      ["wb_watch", "acting"],
      ["wiki_read", "none", "reply text; reads the bundled wiki pages"],
      ["wiki_search", "none", "reply text; reads the bundled wiki pages"],
      ["workshop_info", "none"],
      ["workshop_lookup", "none", "reply text; reads local addon metadata in configured Workshop, loose addons and packed roots"],
      ["workshop_publish", "acting"],
      ["world_diff", "none"],
    ] as [string, LaneClass | `lifted: ${LiftedWrites}`, string?][]
  ).map(([name, column, profile]) => {
    const [lane, writes] = column.split(": ") as [LaneClass, LiftedWrites?];
    return Object.freeze({ name, lane, writes, profile });
  }),
);

export interface ProfileTool {
  name: string;
  reason: string;
}

export const PROFILE_TOOLS: readonly Readonly<ProfileTool>[] = Object.freeze(
  TOOL_TABLE.flatMap((t) => (t.profile === undefined ? [] : [Object.freeze({ name: t.name, reason: t.profile })])),
);

const requiresWriteRoots = (t: ProfileTool) => [NEW_FILE, NEW_MENU, NEW_SCENARIO].includes(t.reason);

const LANES = new Map(TOOL_TABLE.map((t) => [t.name, t]));

export function toolLaneRefusal(config: Pick<Config, "lane" | "profile">, name: string, action?: unknown): string | undefined {
  if (name === "wb_close") {
    const refusal = profileLaneCloseRefusal(config);
    if (refusal) return refusal;
  }
  const { lane, writes } = LANES.get(name) ?? {};
  if (lane === "none" || lane === "read") return undefined;
  if (lane !== "lifted" || !writes || !isLiftedLane(config)) return laneActingRefusal(config, name);
  const writing = WRITING_ACTIONS.get(name);
  if (writing && !writing.includes(String(action))) return undefined;
  if (name === "wb_entity_modify") return laneActingRefusal(config, `${name} ${String(action)}`);
  return writes === "writes files" ? laneFileRefusal(config, writing ? `${name} ${String(action)}` : name) : undefined;
}

export function laneTools(server: McpServer, config: Config): McpServer {
  if (laneActingRefusal(config) === undefined) return server;
  const held = new Map<string, string>();
  const inner = server.server;
  const set = inner.setRequestHandler.bind(inner) as (schema: unknown, handler: (...a: any[]) => unknown) => void;
  inner.setRequestHandler = ((schema: unknown, handler: (...a: any[]) => unknown) =>
    set(schema, schema !== CallToolRequestSchema ? handler : (request: { params: { name: string; arguments?: { action?: unknown } } }, extra: unknown) => {
      const { name, arguments: args } = request.params;
      const text = held.get(name) ?? (WRITING_ACTIONS.has(name) ? toolLaneRefusal(config, name, args?.action) : undefined);
      return text === undefined ? handler(request, extra) : { content: [{ type: "text", text }], isError: true };
    })) as typeof inner.setRequestHandler;
  return new Proxy(server, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      if (key !== "registerTool") return value.bind(target);
      return (name: string, ...rest: unknown[]) => {
        const refusal = toolLaneRefusal(config, name);
        if (refusal !== undefined) held.set(name, refusal);
        return value.call(target, name, ...rest);
      };
    },
  });
}

export function profileTools(server: McpServer, config: Config): McpServer {
  if (config.profile === undefined) return server;
  const allowed = new Map(PROFILE_TOOLS.filter(t => !requiresWriteRoots(t) || config.writeRoots?.length).map((t) => [t.name, t]));
  const inner = server.server;
  const set = inner.setRequestHandler.bind(inner) as (schema: unknown, handler: (...a: any[]) => unknown) => void;
  inner.setRequestHandler = ((schema: unknown, handler: (...a: any[]) => unknown) =>
    set(schema, schema !== CallToolRequestSchema ? handler : (request: { params: { name: string } }, extra: unknown) => {
      const { name } = request.params;
      if (!allowed.has(name)) {
        if (PROFILE_TOOLS.some(t => t.name === name && requiresWriteRoots(t)))
          throw new McpError(ErrorCode.InvalidParams, `Tool ${name} requires a profile with writeRoots or a stdio session.`);
        throw new McpError(ErrorCode.InvalidParams, `Tool ${name} is not available in profile sessions; use a stdio session for it.`);
      }
      return handler(request, extra);
    })) as typeof inner.setRequestHandler;
  return new Proxy(server, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      if (key !== "registerTool") return value.bind(target);
      return (name: string, ...rest: unknown[]) => (allowed.has(name) ? value.call(target, name, ...rest) : undefined);
    },
  });
}

export function toolsetTools(server: McpServer, config: Pick<Config, "toolset">): McpServer {
  const allowed = config.toolset?.tools;
  if (allowed === undefined) return server;
  const dropped = new Set<string>();
  const inner = server.server;
  const set = inner.setRequestHandler.bind(inner) as (schema: unknown, handler: (...a: any[]) => unknown) => void;
  inner.setRequestHandler = ((schema: unknown, handler: (...a: any[]) => unknown) =>
    set(schema, schema !== CallToolRequestSchema ? handler : (request: { params: { name: string } }, extra: unknown) => {
      const { name } = request.params;
      if (dropped.has(name))
        throw new McpError(ErrorCode.InvalidParams, `Tool ${name} is not available: this server's ENFUSION_TOOLSET or ENFUSION_TOOLS setting leaves it out.`);
      return handler(request, extra);
    })) as typeof inner.setRequestHandler;
  return new Proxy(server, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      if (key !== "registerTool") return value.bind(target);
      return (name: string, ...rest: unknown[]) => {
        if (allowed.has(name)) return value.call(target, name, ...rest);
        dropped.add(name);
        return undefined;
      };
    },
  });
}
