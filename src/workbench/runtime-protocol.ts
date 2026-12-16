export const RUNTIME_ARG_TYPES = ["int", "float", "bool", "string", "vector"] as const;
export const RUNTIME_RETURN_TYPES = ["void", ...RUNTIME_ARG_TYPES] as const;
export type RuntimeArgType = (typeof RUNTIME_ARG_TYPES)[number];
export type RuntimeReturnType = (typeof RUNTIME_RETURN_TYPES)[number];

export const RUNTIME_MAX_ARGS = 9;
export const RUNTIME_MAX_STRING = 1024;
export const RUNTIME_MAX_IDENTIFIER = 64;
export const RUNTIME_MAX_RECEIPT = 64;
export const RUNTIME_MAX_ENTITY_NAME = 256;
export const RUNTIME_TOKEN_LENGTH = 32;
export const RUNTIME_MAX_TOKEN_LINES = 64;
export const RUNTIME_TOKEN_DIR = "EnfusionMCP/runtime/";
export const RUNTIME_TOKEN_SUFFIX = ".token";

export type RuntimeArg = { type: RuntimeArgType; value: string };

export type RuntimeInspectRequest = { token: string; entityName: string };
export type RuntimeInspectReply = {
  status: "ok" | "refused";
  message: string;
  inPlayMode: boolean;
  entityName: string;
  entityClass: string;
  components: { class: string; fields: { name: string; type: RuntimeArgType; value: string; withheld?: boolean }[]; skipped: number }[];
};

export type RuntimeCallRequest = {
  token: string;
  receipt: string;
  entityName: string;
  componentClass: string;
  method: string;
  args: RuntimeArg[];
  returnType: RuntimeReturnType;
};
export type RuntimeCallReply = {
  status: "ok" | "refused";
  message: string;
  inPlayMode: boolean;
  called: boolean;
  returnType: RuntimeReturnType | "";
  returnValue: string;
  withheld: boolean;
  truncated: boolean;
  returnLength: number;
  receipt: string;
};
export type RawRuntimeCallReply = Omit<RuntimeCallReply, "inPlayMode" | "called" | "withheld" | "truncated"> & {
  inPlayMode: number | boolean;
  called: number | boolean;
  withheld: number | boolean;
  truncated: number | boolean;
};

const objectRows = (rows: unknown): any[] => (Array.isArray(rows) ? rows : []).filter((r) => r !== null && typeof r === "object" && !Array.isArray(r));

export function normalizeRuntimeInspectReply(raw: unknown): RuntimeInspectReply {
  const reply = raw as RuntimeInspectReply;
  return {
    ...reply,
    inPlayMode: Boolean(reply.inPlayMode),
    components: objectRows(reply.components).map((c) => ({ ...c, fields: objectRows(c.fields) })),
  };
}

export function normalizeRuntimeCallReply(raw: RawRuntimeCallReply): RuntimeCallReply {
  return { ...raw, inPlayMode: Boolean(raw.inPlayMode), called: Boolean(raw.called), withheld: Boolean(raw.withheld), truncated: Boolean(raw.truncated) };
}

const matches = (pattern: RegExp, text: unknown): boolean => typeof text === "string" && pattern.test(text);

export const isRuntimeToken = (text: unknown): boolean => matches(/^[0-9a-f]{32}$/, text);
export const isRuntimeIdentifier = (text: unknown): boolean => matches(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, text);
export const isRuntimeReceipt = (text: unknown): boolean => matches(/^[A-Za-z0-9-]{1,64}$/, text);
export const isRuntimeEntityName = (text: unknown): boolean =>
  typeof text === "string" && text !== "" && Buffer.byteLength(text, "utf8") <= RUNTIME_MAX_ENTITY_NAME && !/[\u0000-\u001f\u007f-\u009f]/.test(text);

export const runtimeTextHoldsToken = (text: unknown, token: unknown): boolean => isRuntimeToken(token) && typeof text === "string" && text.includes(token as string);

export function runtimeRequestRepeatsToken(req: Partial<RuntimeCallRequest>): boolean {
  const args: unknown = req.args;
  const values = Array.isArray(args) ? args.filter((a) => a?.type === "string").map((a) => a.value) : [];
  return [req.receipt, req.entityName, req.componentClass, req.method, ...values].some((v) => runtimeTextHoldsToken(v, req.token));
}

const FLOAT = "-?[0-9]{1,9}(\\.[0-9]{1,9})?";
const floatValue = new RegExp(`^${FLOAT}$`);
const vectorValue = new RegExp(`^${FLOAT} ${FLOAT} ${FLOAT}$`);

const valueOk: Record<RuntimeArgType, (value: string) => boolean> = {
  int: (v) => /^-?[0-9]{1,10}$/.test(v) && Number(v) >= -2147483648 && Number(v) <= 2147483647,
  float: (v) => floatValue.test(v),
  bool: (v) => v === "true" || v === "false",
  string: (v) => Buffer.byteLength(v, "utf8") <= RUNTIME_MAX_STRING,
  vector: (v) => vectorValue.test(v),
};

export function runtimeArgError(args: readonly { type: string; value: string }[]): string | null {
  if (!Array.isArray(args)) return "args must be an array";
  if (args.length > RUNTIME_MAX_ARGS) return `at most ${RUNTIME_MAX_ARGS} args`;
  for (const [i, arg] of args.entries()) {
    const { type, value } = arg ?? {};
    if (!(RUNTIME_ARG_TYPES as readonly string[]).includes(type)) return `args[${i}]: type must be int, float, bool, string or vector`;
    if (typeof value !== "string" || !valueOk[type as RuntimeArgType](value)) return `args[${i}]: value is not a valid ${type}`;
  }
  return null;
}

export function runtimeKey(exe: string, nonce?: string): string | undefined {
  const base = exe.split(/[\\/]/).pop()!.replace(/\.exe$/i, "").replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (!/^[a-z0-9_-]{1,64}$/.test(base)) return undefined;
  if (nonce === undefined && base === "armareforgerworkbenchsteamdiag") return "";
  return isRuntimeToken(nonce) ? `.${base}.${nonce}` : undefined;
}

export function runtimeTokenRelPath(token: string, key = ""): string {
  if (!isRuntimeToken(token)) throw new Error("runtime token must be 32 lowercase hex characters");
  if (key && !/^\.[a-z0-9_-]{1,64}\.[a-f0-9]{32}$/.test(key)) throw new Error("invalid runtime file key");
  return `${RUNTIME_TOKEN_DIR}${token}${key}${RUNTIME_TOKEN_SUFFIX}`;
}

export function runtimeTokenText(token: string, allow: readonly { componentClass: string; method: string }[]): string {
  if (!isRuntimeToken(token)) throw new Error("runtime token must be 32 lowercase hex characters");
  if (!Array.isArray(allow)) throw new Error("allow must be an array");
  if (allow.length > RUNTIME_MAX_TOKEN_LINES - 1) throw new Error(`at most ${RUNTIME_MAX_TOKEN_LINES - 1} allow entries`);
  const lines = Array.from(allow, (entry) => {
    const { componentClass, method } = entry ?? {};
    if (!isRuntimeIdentifier(componentClass) || !isRuntimeIdentifier(method)) throw new Error("allow entries need identifiers as componentClass and method");
    return `allow ${componentClass} ${method}`;
  });
  return [token, ...lines, ""].join("\n");
}

export const DIAG_MENU_FAMILIES = {
  SCR_DebugMenuID: ["GetValue", "SetValue"],
  EDiagMenu: ["GetEngineValue", "SetEngineValue"],
} as const;
export const DIAG_MENU_RANGE_FAMILIES = {
  SCR_DebugMenuID: ["GetRangeValue", "SetRangeValue"],
} as const;
export const DIAG_MENU_RANGE_ENTRIES: { SCR_DebugMenuID: readonly string[] } = {
  SCR_DebugMenuID: [
    "DEBUGUI_AIMMODIFIER_ANG_X",
    "DEBUGUI_AIMMODIFIER_ANG_Y",
    "DEBUGUI_AIMMODIFIER_ANG_Z",
    "DEBUGUI_AIMMODIFIER_LIN_X",
    "DEBUGUI_AIMMODIFIER_LIN_Y",
    "DEBUGUI_AIMMODIFIER_LIN_Z",
    "DEBUGUI_AIMMODIFIER_TURN_X",
    "DEBUGUI_AIMMODIFIER_TURN_Y",
    "DEBUGUI_CHARACTER_ADS_CAMERA",
    "DEBUGUI_CHARACTER_DEBUG_VIEW",
    "DEBUGUI_EDITOR_ENTITIES_ACCESS_KEY",
    "DEBUGUI_EDITOR_ENTITIES_LOG_TYPE",
    "DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_ACCESS_KEY",
    "DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_LAYER",
    "DEBUGUI_EDITOR_GUI_TOOLBAR_FILL",
    "DEBUGUI_EDITOR_MODE",
    "DEBUGUI_EDITOR_NETWORK_DELAY",
    "DEBUGUI_EDITOR_TRANSFORM_VERTICAL_MODE",
    "DEBUGUI_RADIALMENU_CUSTOM_SIZE",
    "DEBUGUI_RADIALMENU_ENTRY_COUNT",
    "DEBUGUI_UI_SET_DPI_SCALE",
  ],
};
export type DiagMenuType = keyof typeof DIAG_MENU_FAMILIES;
export type DiagMenuRequest = { token: string; receipt: string; action: "get" | "set" | "toggle"; enumType: DiagMenuType; name: string; value: string };
export type DiagMenuReply = Pick<DiagMenuRequest, "receipt" | "enumType" | "name"> & {
  status: "ok" | "refused"; message: string; inPlayMode: boolean | 0 | 1; before: string; after: string; written: boolean | 0 | 1;
};

export const DIAG_MENU_ENTRIES: Record<DiagMenuType, readonly string[]> = {
  EDiagMenu: ["DM_REND_SHOWVOLUMETRICRAYS"],
  SCR_DebugMenuID: [
    "DEBUGUI_ADDONS_INFO",
    "DEBUGUI_AIMMODIFIER_RESET",
    "DEBUGUI_AI_COMMS_HANDLERS",
    "DEBUGUI_AI_DEBUG_CATEGORY",
    "DEBUGUI_AI_DEBUG_COVERS",
    "DEBUGUI_AI_FIRETEAMS",
    "DEBUGUI_AI_OPEN_DEBUG_PANEL",
    "DEBUGUI_AI_PRINT_ACTIVITY",
    "DEBUGUI_AI_PRINT_DEBUG",
    "DEBUGUI_AI_PRINT_GROUP_INFO",
    "DEBUGUI_AI_PRINT_SHOT_STATISTICS",
    "DEBUGUI_AI_SELECT_FIXED_AGENT",
    "DEBUGUI_AI_SEND_MESSAGE",
    "DEBUGUI_AI_SET_BT_BREAKPOINT",
    "DEBUGUI_AI_SHOW_AIM_LEAD_DEBUG",
    "DEBUGUI_AI_SHOW_COMMANDING_WAYPOINT_POSITIONS",
    "DEBUGUI_AI_SHOW_DEBUG_SHAPES",
    "DEBUGUI_AI_SHOW_FRIENDLY_IN_AIM",
    "DEBUGUI_AI_SHOW_GRENADE_POSITIONS",
    "DEBUGUI_AI_SHOW_GRENADE_TRACE",
    "DEBUGUI_AI_SHOW_ILLUM_FLARES_POSITIONS",
    "DEBUGUI_AI_SHOW_PERCEPTION_PANEL",
    "DEBUGUI_AI_SHOW_SEARCH_AND_DESTROY",
    "DEBUGUI_AI_SHOW_SECTOR_THREAT_FILTER",
    "DEBUGUI_AI_SHOW_SUPPRESS_DEBUG",
    "DEBUGUI_AI_SHOW_TARGET_AIMPOINT",
    "DEBUGUI_AI_SHOW_TARGET_LASTSEEN",
    "DEBUGUI_AI_SHOW_TARGET_PROJECTED_SIZE",
    "DEBUGUI_AI_SUBGROUPS",
    "DEBUGUI_AI_TARGET_CLUSTERS",
    "DEBUGUI_AMBIENT_LIFE",
    "DEBUGUI_AMBIENT_VEHICLE_SPAWNER",
    "DEBUGUI_ANALYTICS_DATA_COLLECTION_ENABLE_DIAG",
    "DEBUGUI_AUTOTEST_PROGRESS",
    "DEBUGUI_CAMPAIGN_BECOME_COMMANDER_DEBUG",
    "DEBUGUI_CAMPAIGN_INSTANT_BUILDING",
    "DEBUGUI_CAMPAIGN_MILITARY_SUPPLY_ALLOCATION_DEBUG",
    "DEBUGUI_CAMPAIGN_RANK_DOWN",
    "DEBUGUI_CAMPAIGN_RANK_UP",
    "DEBUGUI_CAMPAIGN_VICTORY_BLUFOR",
    "DEBUGUI_CAMPAIGN_VICTORY_OPFOR",
    "DEBUGUI_CAMPAIGN_XP_DOWN",
    "DEBUGUI_CAMPAIGN_XP_UP",
    "DEBUGUI_CHARACTER_ADDITIONAL_CAMERASHAKE_DISABLE",
    "DEBUGUI_CHARACTER_CAMERASHAKE_TEST_WINDOW",
    "DEBUGUI_CHARACTER_HITREACTION_AIMMODIFIER",
    "DEBUGUI_CHARACTER_HYDRATION_STAMINA_BOOST",
    "DEBUGUI_CHARACTER_KILLED_LOG",
    "DEBUGUI_CHARACTER_LOG_PLAYER_DAMAGE",
    "DEBUGUI_CHARACTER_MENU",
    "DEBUGUI_CHARACTER_NOBANKING",
    "DEBUGUI_CHARACTER_RECOIL_CAMERASHAKE_DISABLE",
    "DEBUGUI_CHARACTER_SHOW_FACTION_OUTFIT",
    "DEBUGUI_CHARACTER_SHOW_XP",
    "DEBUGUI_CHARACTER_TRANSFORMATION",
    "DEBUGUI_DATA_COLLECTION_ENABLE_DIAG",
    "DEBUGUI_DEPLOYABLE_SPAWNPOINTS_ENABLE_DIAG",
    "DEBUGUI_DESTRUCTION_ENABLE_DIAG",
    "DEBUGUI_DRAW_CAMERA_COLLISION_SOLVER",
    "DEBUGUI_EDITOR_ACTIONS_MENU_SHOWDISABLED",
    "DEBUGUI_EDITOR_ASYNC_LOAD_DEBUG",
    "DEBUGUI_EDITOR_BUDGET_TO_CLEAR",
    "DEBUGUI_EDITOR_CAN_CLOSE",
    "DEBUGUI_EDITOR_CAN_OPEN",
    "DEBUGUI_EDITOR_CLEAR_SELECTED_BUDGET",
    "DEBUGUI_EDITOR_ENTITIES_ACCESS_KEY_ADMIN",
    "DEBUGUI_EDITOR_ENTITIES_ACCESS_KEY_TOGGLE",
    "DEBUGUI_EDITOR_ENTITIES_BUDGET_CAP",
    "DEBUGUI_EDITOR_ENTITIES_DISABLE",
    "DEBUGUI_EDITOR_ENTITIES_LOG_ACCESS_KEYS",
    "DEBUGUI_EDITOR_ENTITIES_LOG_ALL",
    "DEBUGUI_EDITOR_ENTITIES_LOG_AVAILABLE",
    "DEBUGUI_EDITOR_ENTITIES_LOG_BUDGET_CHANGES",
    "DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_ACCESS_KEY_TOGGLE",
    "DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_FOCUS",
    "DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_SELECT",
    "DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_SHOW",
    "DEBUGUI_EDITOR_FORCE_LIMITED",
    "DEBUGUI_EDITOR_GUI_TOOLTIP_DEBUG",
    "DEBUGUI_EDITOR_IS_OPENED",
    "DEBUGUI_EDITOR_SAVE_PHOTO_SCREENSHOT_SHOW",
    "DEBUGUI_EDITOR_SHOW_DEBUG",
    "DEBUGUI_EDITOR_TRANSFORM_CANCEL",
    "DEBUGUI_EDITOR_TRANSFORM_CONFIRM",
    "DEBUGUI_EDITOR_TRANSFORM_START",
    "DEBUGUI_EDITOR_TRANSFORM_VERTICAL_SNAP",
    "DEBUGUI_GAME_BOUNDS_OVERLAP_PREFAB",
    "DEBUGUI_GAME_COPY_ENF_VIEW_LINK",
    "DEBUGUI_GAME_CURSOR_TARGET_PREFAB",
    "DEBUGUI_GAME_MODE",
    "DEBUGUI_GROUPS_ENABLE_DIAG",
    "DEBUGUI_HINT_IGNORE_SHOWN",
    "DEBUGUI_INPUT_MANAGER",
    "DEBUGUI_INTERACTION_SKIP_DURATION",
    "DEBUGUI_ITEM_PLACEMENT_VISUALIZATION",
    "DEBUGUI_MANUAL_CAMERA_CONTROL_PLAYER",
    "DEBUGUI_MANUAL_CAMERA_DEBUG",
    "DEBUGUI_MANUAL_CAMERA_FREE",
    "DEBUGUI_MANUAL_CAMERA_SPEED_BOOST_UP",
    "DEBUGUI_MANUAL_CAMERA_UNLIMITED",
    "DEBUGUI_MANUAL_CAMERA_VIEW_LINK",
    "DEBUGUI_NEWTUTORIAL_COURSE_FINISH_STAGE",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_AID",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_DRIVING",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_ENGINEERING",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_FIRESUPPORT",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_FIRING",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_HELICOPTERS",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_LEADERSHIP",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_LONGRANGE",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_MAINTENANCE",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_NAVIGATION",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_OBSTACLE",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_SEIZING",
    "DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_SPECIAL",
    "DEBUGUI_NEWTUTORIAL_COURSE_MOVE_TO_WP",
    "DEBUGUI_NEWTUTORIAL_COURSE_SKIP_AI_DRIVING",
    "DEBUGUI_NEWTUTORIAL_DISABLE_COURSE_REQUIREMENTS",
    "DEBUGUI_NEWTUTORIAL_DRAW_AREA_RESTRICTIONS",
    "DEBUGUI_NEWTUTORIAL_DUMP_STAGES_INTO_LOG",
    "DEBUGUI_NEWTUTORIAL_FINISH_EVERYTHING",
    "DEBUGUI_NEWTUTORIAL_REGENERATE_TASKS",
    "DEBUGUI_NEWTUTORIAL_SET_EVENING_TIME",
    "DEBUGUI_NEWTUTORIAL_SKIP_INTRO",
    "DEBUGUI_PARTICLES_CONTACT_COMPONENT",
    "DEBUGUI_RADIALMENU_CLOSE_ON_PERFORM",
    "DEBUGUI_RADIALMENU_CLOSE_ON_RELEASE_OPEN",
    "DEBUGUI_RADIALMENU_CONFIG_DEBUG",
    "DEBUGUI_RADIALMENU_CUSTOM_SIZE_ENABLE",
    "DEBUGUI_RADIALMENU_DESELECT_IN_CENTER",
    "DEBUGUI_RADIALMENU_DIAGNOSTICS",
    "DEBUGUI_RADIALMENU_ENTRY_COUNT_ENABLE",
    "DEBUGUI_RADIALMENU_LOGGING",
    "DEBUGUI_RADIALMENU_PERFORM_ON_CLOSE",
    "DEBUGUI_RADIALMENU_USE_LARGE_SIZE",
    "DEBUGUI_RESPAWN_COMPONENT_DIAG",
    "DEBUGUI_RESPAWN_COMPONENT_TIME",
    "DEBUGUI_RESPAWN_PLAYER_FACTION_DIAG",
    "DEBUGUI_RESPAWN_PLAYER_LOADOUT_DIAG",
    "DEBUGUI_RESPAWN_TIMER_COMPONENT",
    "DEBUGUI_SCENARIO_FRAMEWORK_ACTION_INSPECTOR",
    "DEBUGUI_SCENARIO_FRAMEWORK_CONDITION_INSPECTOR",
    "DEBUGUI_SCENARIO_FRAMEWORK_DEBUG_ACTIONS",
    "DEBUGUI_SCENARIO_FRAMEWORK_DEBUG_AREAS",
    "DEBUGUI_SCENARIO_FRAMEWORK_FINISH_TASK",
    "DEBUGUI_SCENARIO_FRAMEWORK_LAYER_INSPECTOR",
    "DEBUGUI_SCENARIO_FRAMEWORK_LOGIC_INSPECTOR",
    "DEBUGUI_SCENARIO_FRAMEWORK_PLUGIN_INSPECTOR",
    "DEBUGUI_SCENARIO_FRAMEWORK_REGISTERED_AREAS",
    "DEBUGUI_SCENARIO_FRAMEWORK_TASKS",
    "DEBUGUI_SCORING_SYSTEM",
    "DEBUGUI_SHOW_INTERIOR_BOUNDING_BOX",
    "DEBUGUI_SHOW_PHYSICS_HELPER_TRACE",
    "DEBUGUI_SINGLEPLAYER_DISABLE_GAMEOVER",
    "DEBUGUI_SINGLEPLAYER_DISABLE_TIME_PAUSE",
    "DEBUGUI_SOUNDS_GLOBAL_VARIABLES",
    "DEBUGUI_SOUNDS_MPDESTRUCTION_SHOW_IMPULSEVALUES",
    "DEBUGUI_SOUNDS_PRINT_MELEESURFACE",
    "DEBUGUI_SOUNDS_RANDOM_POSITIONAL_SOUNDS",
    "DEBUGUI_SOUNDS_RELOAD_AMBIENT_SOUNDS_CONFIGS",
    "DEBUGUI_SOUNDS_SOUND_MANAGER",
    "DEBUGUI_TASKS_CREATE",
    "DEBUGUI_TASKS_LIST",
    "DEBUGUI_UI_CLOSE_ALL_MENUS",
    "DEBUGUI_UI_LOG_UNDER_CURSOR",
    "DEBUGUI_UI_MAP_DEBUG_OPTIONS",
    "DEBUGUI_UI_MAP_FORECAST_COOLDOWN",
    "DEBUGUI_UI_OPEN_MAIN_MENU",
    "DEBUGUI_UI_SHOW_ALL_SETTINGS",
    "DEBUGUI_VEHICLES_COLLISIONS",
    "DEBUGUI_VEHICLES_FUEL_CONSUMPTION",
    "DEBUGUI_VEHICLES_SOUNDIMPACT_DIAG",
    "DEBUGUI_VEHICLES_UNFLIP",
    "DEBUGUI_VOTING_ENABLE_ALL",
    "DEBUGUI_WEAPONS_ALLOW_INSPECTION_LOOKAT",
    "DEBUGUI_WEAPONS_BLAST",
    "DEBUGUI_WEAPONS_OPTICS",
    "DEBUGUI_WEAPONS_OPTICS_USE_2D",
    "DEBUGUI_WEAPONS_PIP_SIGHTS",
    "DEBUGUI_WEAPONS_TURRET_RECOIL_DISABLE",
  ],
};
