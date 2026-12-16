class EMCP_WB_EditorControlRequest : JsonApiStruct
{
	string action;
	bool debugMode;
	bool fullScreen;
	string path;
	string expectedWorld;

	void EMCP_WB_EditorControlRequest()
	{
		RegV("action");
		RegV("debugMode");
		RegV("fullScreen");
		RegV("path");
		RegV("expectedWorld");
	}
}

class EMCP_WB_EditorControlResponse : JsonApiStruct
{
	string status;
	string action;
	string message;
	bool saved;
	string worldPath;
	string absPath;
	bool prefabEditMode;
	bool gameMode;
	int entityCount;
	int guards;

	void EMCP_WB_EditorControlResponse()
	{
		RegV("status");
		RegV("action");
		RegV("message");
		RegV("saved");
		RegV("worldPath");
		RegV("absPath");
		RegV("prefabEditMode");
		RegV("gameMode");
		RegV("entityCount");
		RegV("guards");
	}
}

class EMCP_SaveGuard
{
	static string Refusal(WorldEditor worldEditor)
	{
		if (worldEditor.IsPrefabEditMode())
			return "Prefab edit mode: wb_save saves worlds. Use wb_prefabs save for the prefab.";
		WorldEditorAPI api = worldEditor.GetApi();
		string worldPath;
		if (api)
			api.GetWorldPath(worldPath);
		if (worldPath == "")
			return "No world file: the open world is unnamed, and saving it would open the blocking 'Save world as' dialog.";
		if (api.IsGameMode())
			return "Play mode: stop it with wb_stop before saving.";
		return "";
	}

	static string OtherWorld(WorldEditor worldEditor, string expectedWorld)
	{
		string worldPath;
		WorldEditorAPI api = worldEditor.GetApi();
		if (api)
			api.GetWorldPath(worldPath);
		if (worldPath == expectedWorld)
			return "";
		return "The open world is " + worldPath + ", not " + expectedWorld + ". Nothing was saved.";
	}
}

class EMCP_WB_EditorControl : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_EditorControlRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_EditorControlRequest req = EMCP_WB_EditorControlRequest.Cast(request);
		EMCP_WB_EditorControlResponse resp = new EMCP_WB_EditorControlResponse();
		resp.action = req.action;

		WorldEditor worldEditor = Workbench.GetModule(WorldEditor);
		if (!worldEditor && req.action != "worldInfo")
		{
			resp.status = "error";
			resp.message = "WorldEditor module not available";
			return resp;
		}

		if (req.action == "play")
		{
			worldEditor.SwitchToGameMode(req.debugMode, req.fullScreen);
			resp.status = "ok";
			resp.message = "Switched to game mode";
		}
		else if (req.action == "stop")
		{
			worldEditor.SwitchToEditMode();
			resp.status = "ok";
			resp.message = "Switched to edit mode";
		}
		else if (req.action == "worldInfo")
		{
			WorldEditorAPI infoApi;
			if (worldEditor)
				infoApi = worldEditor.GetApi();
			string infoPath;
			string infoAbs;
			if (infoApi)
			{
				infoApi.GetWorldPath(infoPath);
				resp.gameMode = infoApi.IsGameMode();
				resp.entityCount = infoApi.GetEditorEntityCount();
			}
			else if (GetGame() && GetGame().GetWorld())
				resp.gameMode = true;
			if (infoPath != "" && !Workbench.GetAbsolutePath(infoPath, infoAbs, true))
				infoAbs = "";
			resp.worldPath = infoPath;
			resp.absPath = infoAbs;
			resp.prefabEditMode = worldEditor && worldEditor.IsPrefabEditMode();
			resp.guards = 1;
			resp.status = "ok";
		}
		else if (req.action == "save")
		{
			string refusal = EMCP_SaveGuard.Refusal(worldEditor);
			if (refusal == "")
				refusal = EMCP_SaveGuard.OtherWorld(worldEditor, req.expectedWorld);
			if (refusal != "")
			{
				resp.status = "error";
				resp.message = refusal;
			}
			else
			{
				resp.saved = worldEditor.Save();
				resp.status = "ok";
				resp.message = "Save() returned " + resp.saved.ToString();
			}
		}
		else if (req.action == "saveAs")
		{
			resp.status = "error";
			resp.message = "Save As is not reachable from the 1.8 script API: GameWorldEditor (which has SaveWorldAs) is not a Workbench module, GetGame().GetWorldEditor() returns null in Workbench, and the World Editor module has only Save(). Save under a new name by hand (File > Save World As). Nothing was saved.";
		}
		else if (req.action == "undo")
		{
			WorldEditorAPI api = worldEditor.GetApi();
			if (api)
			{
				array<string> menuPath = {};
				menuPath.Insert("Edit");
				menuPath.Insert("Undo");
				worldEditor.ExecuteAction(menuPath);
				resp.status = "ok";
				resp.message = "Undo executed";
			}
			else
			{
				resp.status = "error";
				resp.message = "WorldEditorAPI not available for undo";
			}
		}
		else if (req.action == "redo")
		{
			array<string> menuPath = {};
			menuPath.Insert("Edit");
			menuPath.Insert("Redo");
			worldEditor.ExecuteAction(menuPath);
			resp.status = "ok";
			resp.message = "Redo executed";
		}
		else if (req.action == "openResource")
		{
			if (req.path == "")
			{
				resp.status = "error";
				resp.message = "path parameter required for openResource action";
			}
			else
			{
				bool opened = Workbench.OpenResource(req.path);
				if (!opened)
					opened = worldEditor.SetOpenedResource(req.path);
				if (opened)
				{
					resp.status = "ok";
					resp.message = "Opened resource: " + req.path;
				}
				else
				{
					resp.status = "error";
					resp.message = "Workbench could not open: " + req.path + " (use a path relative to an addon, e.g. Scripts/Game/X.c, or a {GUID}path)";
				}
			}
		}
		else
		{
			resp.status = "error";
			resp.message = "Unknown action: " + req.action + ". Valid: play, stop, save, worldInfo, undo, redo, openResource";
		}

		return resp;
	}
}
