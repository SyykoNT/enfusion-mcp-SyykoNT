class EMCP_WB_DiagMenuRequest : JsonApiStruct
{
	string token;
	string receipt;
	string action;
	string enumType;
	string name;
	string value;

	void EMCP_WB_DiagMenuRequest()
	{
		RegV("token");
		RegV("receipt");
		RegV("action");
		RegV("enumType");
		RegV("name");
		RegV("value");
	}
}

class EMCP_WB_DiagMenuReply : JsonApiStruct
{
	string status;
	string message;
	bool inPlayMode;
	string receipt;
	string enumType;
	string name;
	string before;
	string after;
	bool written;

	void EMCP_WB_DiagMenuReply()
	{
		RegV("status");
		RegV("message");
		RegV("inPlayMode");
		RegV("receipt");
		RegV("enumType");
		RegV("name");
		RegV("before");
		RegV("after");
		RegV("written");
	}
}

class EMCP_WB_DiagMenu : NetApiHandler
{
	static ref array<string> RANGE_ENTRIES = {
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_ANG_X",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_ANG_Y",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_ANG_Z",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_LIN_X",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_LIN_Y",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_LIN_Z",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_TURN_X",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_TURN_Y",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_ADS_CAMERA",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_DEBUG_VIEW",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_ACCESS_KEY",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_LOG_TYPE",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_ACCESS_KEY",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_LAYER",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_GUI_TOOLBAR_FILL",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_MODE",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_NETWORK_DELAY",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_TRANSFORM_VERTICAL_MODE",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_CUSTOM_SIZE",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_ENTRY_COUNT",
		"SCR_DebugMenuID.DEBUGUI_UI_SET_DPI_SCALE"
	};

	static ref array<string> ENTRIES = {
		"EDiagMenu.DM_REND_SHOWVOLUMETRICRAYS",
		"SCR_DebugMenuID.DEBUGUI_ADDONS_INFO",
		"SCR_DebugMenuID.DEBUGUI_AIMMODIFIER_RESET",
		"SCR_DebugMenuID.DEBUGUI_AI_COMMS_HANDLERS",
		"SCR_DebugMenuID.DEBUGUI_AI_DEBUG_CATEGORY",
		"SCR_DebugMenuID.DEBUGUI_AI_DEBUG_COVERS",
		"SCR_DebugMenuID.DEBUGUI_AI_FIRETEAMS",
		"SCR_DebugMenuID.DEBUGUI_AI_OPEN_DEBUG_PANEL",
		"SCR_DebugMenuID.DEBUGUI_AI_PRINT_ACTIVITY",
		"SCR_DebugMenuID.DEBUGUI_AI_PRINT_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_AI_PRINT_GROUP_INFO",
		"SCR_DebugMenuID.DEBUGUI_AI_PRINT_SHOT_STATISTICS",
		"SCR_DebugMenuID.DEBUGUI_AI_SELECT_FIXED_AGENT",
		"SCR_DebugMenuID.DEBUGUI_AI_SEND_MESSAGE",
		"SCR_DebugMenuID.DEBUGUI_AI_SET_BT_BREAKPOINT",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_AIM_LEAD_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_COMMANDING_WAYPOINT_POSITIONS",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_DEBUG_SHAPES",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_FRIENDLY_IN_AIM",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_GRENADE_POSITIONS",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_GRENADE_TRACE",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_ILLUM_FLARES_POSITIONS",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_PERCEPTION_PANEL",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_SEARCH_AND_DESTROY",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_SECTOR_THREAT_FILTER",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_SUPPRESS_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_TARGET_AIMPOINT",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_TARGET_LASTSEEN",
		"SCR_DebugMenuID.DEBUGUI_AI_SHOW_TARGET_PROJECTED_SIZE",
		"SCR_DebugMenuID.DEBUGUI_AI_SUBGROUPS",
		"SCR_DebugMenuID.DEBUGUI_AI_TARGET_CLUSTERS",
		"SCR_DebugMenuID.DEBUGUI_AMBIENT_LIFE",
		"SCR_DebugMenuID.DEBUGUI_AMBIENT_VEHICLE_SPAWNER",
		"SCR_DebugMenuID.DEBUGUI_ANALYTICS_DATA_COLLECTION_ENABLE_DIAG",
		"SCR_DebugMenuID.DEBUGUI_AUTOTEST_PROGRESS",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_BECOME_COMMANDER_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_INSTANT_BUILDING",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_MILITARY_SUPPLY_ALLOCATION_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_RANK_DOWN",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_RANK_UP",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_VICTORY_BLUFOR",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_VICTORY_OPFOR",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_XP_DOWN",
		"SCR_DebugMenuID.DEBUGUI_CAMPAIGN_XP_UP",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_ADDITIONAL_CAMERASHAKE_DISABLE",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_CAMERASHAKE_TEST_WINDOW",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_HITREACTION_AIMMODIFIER",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_HYDRATION_STAMINA_BOOST",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_KILLED_LOG",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_LOG_PLAYER_DAMAGE",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_MENU",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_NOBANKING",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_RECOIL_CAMERASHAKE_DISABLE",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_SHOW_FACTION_OUTFIT",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_SHOW_XP",
		"SCR_DebugMenuID.DEBUGUI_CHARACTER_TRANSFORMATION",
		"SCR_DebugMenuID.DEBUGUI_DATA_COLLECTION_ENABLE_DIAG",
		"SCR_DebugMenuID.DEBUGUI_DEPLOYABLE_SPAWNPOINTS_ENABLE_DIAG",
		"SCR_DebugMenuID.DEBUGUI_DESTRUCTION_ENABLE_DIAG",
		"SCR_DebugMenuID.DEBUGUI_DRAW_CAMERA_COLLISION_SOLVER",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ACTIONS_MENU_SHOWDISABLED",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ASYNC_LOAD_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_BUDGET_TO_CLEAR",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_CAN_CLOSE",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_CAN_OPEN",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_CLEAR_SELECTED_BUDGET",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_ACCESS_KEY_ADMIN",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_ACCESS_KEY_TOGGLE",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_BUDGET_CAP",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_DISABLE",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_LOG_ACCESS_KEYS",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_LOG_ALL",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_LOG_AVAILABLE",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_LOG_BUDGET_CHANGES",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_ACCESS_KEY_TOGGLE",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_FOCUS",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_SELECT",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_ENTITIES_TEST_ENTITY_SHOW",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_FORCE_LIMITED",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_GUI_TOOLTIP_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_IS_OPENED",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_SAVE_PHOTO_SCREENSHOT_SHOW",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_SHOW_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_TRANSFORM_CANCEL",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_TRANSFORM_CONFIRM",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_TRANSFORM_START",
		"SCR_DebugMenuID.DEBUGUI_EDITOR_TRANSFORM_VERTICAL_SNAP",
		"SCR_DebugMenuID.DEBUGUI_GAME_BOUNDS_OVERLAP_PREFAB",
		"SCR_DebugMenuID.DEBUGUI_GAME_COPY_ENF_VIEW_LINK",
		"SCR_DebugMenuID.DEBUGUI_GAME_CURSOR_TARGET_PREFAB",
		"SCR_DebugMenuID.DEBUGUI_GAME_MODE",
		"SCR_DebugMenuID.DEBUGUI_GROUPS_ENABLE_DIAG",
		"SCR_DebugMenuID.DEBUGUI_HINT_IGNORE_SHOWN",
		"SCR_DebugMenuID.DEBUGUI_INPUT_MANAGER",
		"SCR_DebugMenuID.DEBUGUI_INTERACTION_SKIP_DURATION",
		"SCR_DebugMenuID.DEBUGUI_ITEM_PLACEMENT_VISUALIZATION",
		"SCR_DebugMenuID.DEBUGUI_MANUAL_CAMERA_CONTROL_PLAYER",
		"SCR_DebugMenuID.DEBUGUI_MANUAL_CAMERA_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_MANUAL_CAMERA_FREE",
		"SCR_DebugMenuID.DEBUGUI_MANUAL_CAMERA_SPEED_BOOST_UP",
		"SCR_DebugMenuID.DEBUGUI_MANUAL_CAMERA_UNLIMITED",
		"SCR_DebugMenuID.DEBUGUI_MANUAL_CAMERA_VIEW_LINK",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_FINISH_STAGE",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_AID",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_DRIVING",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_ENGINEERING",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_FIRESUPPORT",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_FIRING",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_HELICOPTERS",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_LEADERSHIP",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_LONGRANGE",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_MAINTENANCE",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_NAVIGATION",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_OBSTACLE",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_SEIZING",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_LOCATION_SPECIAL",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_MOVE_TO_WP",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_COURSE_SKIP_AI_DRIVING",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_DISABLE_COURSE_REQUIREMENTS",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_DRAW_AREA_RESTRICTIONS",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_DUMP_STAGES_INTO_LOG",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_FINISH_EVERYTHING",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_REGENERATE_TASKS",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_SET_EVENING_TIME",
		"SCR_DebugMenuID.DEBUGUI_NEWTUTORIAL_SKIP_INTRO",
		"SCR_DebugMenuID.DEBUGUI_PARTICLES_CONTACT_COMPONENT",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_CLOSE_ON_PERFORM",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_CLOSE_ON_RELEASE_OPEN",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_CONFIG_DEBUG",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_CUSTOM_SIZE_ENABLE",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_DESELECT_IN_CENTER",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_DIAGNOSTICS",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_ENTRY_COUNT_ENABLE",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_LOGGING",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_PERFORM_ON_CLOSE",
		"SCR_DebugMenuID.DEBUGUI_RADIALMENU_USE_LARGE_SIZE",
		"SCR_DebugMenuID.DEBUGUI_RESPAWN_COMPONENT_DIAG",
		"SCR_DebugMenuID.DEBUGUI_RESPAWN_COMPONENT_TIME",
		"SCR_DebugMenuID.DEBUGUI_RESPAWN_PLAYER_FACTION_DIAG",
		"SCR_DebugMenuID.DEBUGUI_RESPAWN_PLAYER_LOADOUT_DIAG",
		"SCR_DebugMenuID.DEBUGUI_RESPAWN_TIMER_COMPONENT",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_ACTION_INSPECTOR",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_CONDITION_INSPECTOR",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_DEBUG_ACTIONS",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_DEBUG_AREAS",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_FINISH_TASK",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_LAYER_INSPECTOR",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_LOGIC_INSPECTOR",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_PLUGIN_INSPECTOR",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_REGISTERED_AREAS",
		"SCR_DebugMenuID.DEBUGUI_SCENARIO_FRAMEWORK_TASKS",
		"SCR_DebugMenuID.DEBUGUI_SCORING_SYSTEM",
		"SCR_DebugMenuID.DEBUGUI_SHOW_INTERIOR_BOUNDING_BOX",
		"SCR_DebugMenuID.DEBUGUI_SHOW_PHYSICS_HELPER_TRACE",
		"SCR_DebugMenuID.DEBUGUI_SINGLEPLAYER_DISABLE_GAMEOVER",
		"SCR_DebugMenuID.DEBUGUI_SINGLEPLAYER_DISABLE_TIME_PAUSE",
		"SCR_DebugMenuID.DEBUGUI_SOUNDS_GLOBAL_VARIABLES",
		"SCR_DebugMenuID.DEBUGUI_SOUNDS_MPDESTRUCTION_SHOW_IMPULSEVALUES",
		"SCR_DebugMenuID.DEBUGUI_SOUNDS_PRINT_MELEESURFACE",
		"SCR_DebugMenuID.DEBUGUI_SOUNDS_RANDOM_POSITIONAL_SOUNDS",
		"SCR_DebugMenuID.DEBUGUI_SOUNDS_RELOAD_AMBIENT_SOUNDS_CONFIGS",
		"SCR_DebugMenuID.DEBUGUI_SOUNDS_SOUND_MANAGER",
		"SCR_DebugMenuID.DEBUGUI_TASKS_CREATE",
		"SCR_DebugMenuID.DEBUGUI_TASKS_LIST",
		"SCR_DebugMenuID.DEBUGUI_UI_CLOSE_ALL_MENUS",
		"SCR_DebugMenuID.DEBUGUI_UI_LOG_UNDER_CURSOR",
		"SCR_DebugMenuID.DEBUGUI_UI_MAP_DEBUG_OPTIONS",
		"SCR_DebugMenuID.DEBUGUI_UI_MAP_FORECAST_COOLDOWN",
		"SCR_DebugMenuID.DEBUGUI_UI_OPEN_MAIN_MENU",
		"SCR_DebugMenuID.DEBUGUI_UI_SHOW_ALL_SETTINGS",
		"SCR_DebugMenuID.DEBUGUI_VEHICLES_COLLISIONS",
		"SCR_DebugMenuID.DEBUGUI_VEHICLES_FUEL_CONSUMPTION",
		"SCR_DebugMenuID.DEBUGUI_VEHICLES_SOUNDIMPACT_DIAG",
		"SCR_DebugMenuID.DEBUGUI_VEHICLES_UNFLIP",
		"SCR_DebugMenuID.DEBUGUI_VOTING_ENABLE_ALL",
		"SCR_DebugMenuID.DEBUGUI_WEAPONS_ALLOW_INSPECTION_LOOKAT",
		"SCR_DebugMenuID.DEBUGUI_WEAPONS_BLAST",
		"SCR_DebugMenuID.DEBUGUI_WEAPONS_OPTICS",
		"SCR_DebugMenuID.DEBUGUI_WEAPONS_OPTICS_USE_2D",
		"SCR_DebugMenuID.DEBUGUI_WEAPONS_PIP_SIGHTS",
		"SCR_DebugMenuID.DEBUGUI_WEAPONS_TURRET_RECOIL_DISABLE"
	};

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_DiagMenuRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_DiagMenuRequest req = EMCP_WB_DiagMenuRequest.Cast(request);
		EMCP_WB_DiagMenuReply resp = new EMCP_WB_DiagMenuReply();
		resp.message = Run(req, resp);
		if (resp.message == "")
			resp.status = "ok";
		else
			resp.status = "refused";
		resp.status = EMCP_WB_Runtime.Withhold(resp.status, req.token);
		resp.message = EMCP_WB_Runtime.Withhold(resp.message, req.token);
		resp.receipt = EMCP_WB_Runtime.Withhold(resp.receipt, req.token);
		resp.enumType = EMCP_WB_Runtime.Withhold(resp.enumType, req.token);
		resp.name = EMCP_WB_Runtime.Withhold(resp.name, req.token);
		resp.before = EMCP_WB_Runtime.Withhold(resp.before, req.token);
		resp.after = EMCP_WB_Runtime.Withhold(resp.after, req.token);
		return resp;
	}

	protected string Run(EMCP_WB_DiagMenuRequest req, EMCP_WB_DiagMenuReply resp)
	{
		if (EMCP_WB_Runtime.HoldsToken(req.receipt, req.token) || EMCP_WB_Runtime.HoldsToken(req.enumType, req.token) || EMCP_WB_Runtime.HoldsToken(req.name, req.token) || EMCP_WB_Runtime.HoldsToken(req.value, req.token))
			return "request repeats the token";
		if (!EMCP_WB_Runtime.IsToken(req.token))
			return "token must be 32 lowercase hex characters";
		if (!EMCP_WB_Runtime.IsReceipt(req.receipt))
			return "receipt must be 1 to 64 letters, digits or hyphens";
		if (req.action != "get" && req.action != "set" && req.action != "toggle")
			return "action must be get, set or toggle";
		if (req.enumType != "SCR_DebugMenuID" && req.enumType != "EDiagMenu")
			return "enumType must be SCR_DebugMenuID or EDiagMenu";
		if (!EMCP_WB_Runtime.IsIdentifier(req.name))
			return "name must be an identifier of up to 64 characters";
		if ((req.action == "set" && !EMCP_WB_Runtime.IsIntValue(req.value) && !EMCP_WB_Runtime.IsFloatValue(req.value)) || (req.action != "set" && req.value != ""))
			return "value is not valid for this action";
		bool allowed;
		if (!EMCP_WB_Runtime.CheckToken(req.token, "", allowed))
			return "token not accepted";
		string label = req.enumType + "." + req.name;
		bool range = RANGE_ENTRIES.Find(label) >= 0;
		if (!range && ENTRIES.Find(label) < 0)
			return label + " is not on the supported entry list";
		if (range && req.action == "toggle")
			return "toggle is for plain entries";
		if (req.action == "set" && ((range && !EMCP_WB_Runtime.IsFloatValue(req.value)) || (!range && !EMCP_WB_Runtime.IsIntValue(req.value))))
			return "value is not valid for this entry";
		if (!GetGame() || !GetGame().InPlayMode())
			return "not in Play: start Play and retry";
		resp.inPlayMode = true;
		resp.receipt = req.receipt;
		resp.enumType = req.enumType;
		resp.name = req.name;
		string error;
		string text;
		if (range)
			text = RangeTemplate(req.action);
		else
			text = Template(req.enumType, req.action);
		ref ScriptModule wrapper = EMCP_WB_Runtime.CompileWrapper(text, error);
		if (!wrapper)
			return "the diag call could not be compiled: " + error;
		array<string> names = {};
		names.Insert(req.name);
		array<int> values = {0, 0, 0};
		array<float> floats = {0.0, 0.0, 0.0};
		if (req.action == "set")
		{
			if (range)
				floats[0] = req.value.ToFloat();
			else
				values[0] = req.value.ToInt();
		}
		bool writing = req.action != "get";
		if (writing)
			Print("EMCP_DIAG begin " + req.receipt + " " + label);
		string outcome;
		bool called;
		if (range)
			called = wrapper.Call(null, "EMCP_DiagRange", false, outcome, names, floats);
		else
			called = wrapper.Call(null, "EMCP_DiagEntry", false, outcome, names, values);
		if (!called)
			outcome = "the diag call failed";
		if (outcome == "unknown")
			outcome = "unknown entry: " + label;
		string end = outcome;
		if (outcome == "")
		{
			if (range)
				resp.before = floats[1].ToString();
			else
				resp.before = values[1].ToString();
			if (writing)
			{
				resp.written = true;
				if (range)
					resp.after = floats[2].ToString();
				else
					resp.after = values[2].ToString();
				end = resp.after;
			}
		}
		if (writing)
			Print("EMCP_DIAG end " + req.receipt + " " + end);
		return outcome;
	}

	protected string Template(string enumType, string action)
	{
		string resolve, read, write;
		if (enumType == "SCR_DebugMenuID")
		{
			resolve = "typename.StringToEnum(SCR_DebugMenuID, names[0])";
			read = "DiagMenu.GetValue(id)";
			write = "DiagMenu.SetValue(id, value);";
		}
		else if (enumType == "EDiagMenu")
		{
			resolve = "typename.StringToEnum(EDiagMenu, names[0])";
			read = "DiagMenu.GetEngineValue(id)";
			write = "DiagMenu.SetEngineValue(id, value);";
		}
		else
			return "";
		string text = "string EMCP_DiagEntry(array<string> names, array<int> values)\n{\n#ifdef ENABLE_DIAG\n";
		text += "int id = " + resolve + ";\nif (id == -1) return \"unknown\";\nvalues[1] = " + read + ";\n";
		if (action != "get")
		{
			if (action == "set")
				text += "int value = values[0];\n";
			else
				text += "int value = 0; if (values[1] == 0) value = 1;\n";
			text += write + "\nvalues[2] = " + read + ";\n";
		}
		return text + "return \"\";\n#else\nreturn \"no diag menu on this Workbench\";\n#endif\n}\n";
	}

	protected string RangeTemplate(string action)
	{
		string resolve = "typename.StringToEnum(SCR_DebugMenuID, names[0])";
		string read = "DiagMenu.GetRangeValue(id)";
		string write = "DiagMenu.SetRangeValue(id, values[0]);";
		string text = "string EMCP_DiagRange(array<string> names, array<float> values)\n{\n#ifdef ENABLE_DIAG\n";
		text += "int id = " + resolve + ";\nif (id == -1) return \"unknown\";\nvalues[1] = " + read + ";\n";
		if (action == "set")
			text += write + "\nvalues[2] = " + read + ";\n";
		return text + "return \"\";\n#else\nreturn \"no diag menu on this Workbench\";\n#endif\n}\n";
	}
}
