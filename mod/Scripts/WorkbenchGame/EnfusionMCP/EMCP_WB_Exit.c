class EMCP_WB_ExitRequest : JsonApiStruct
{
	bool save;
	bool guard;
	string expectedWorld;
	int expectedEntities;

	void EMCP_WB_ExitRequest()
	{
		expectedEntities = -1;
		RegV("save");
		RegV("guard");
		RegV("expectedWorld");
		RegV("expectedEntities");
	}
}

class EMCP_WB_ExitResponse : JsonApiStruct
{
	string status;
	string message;
	bool saved;

	void EMCP_WB_ExitResponse()
	{
		RegV("status");
		RegV("message");
		RegV("saved");
	}
}

class EMCP_WB_Exit : NetApiHandler
{
	static void DoExit()
	{
		Workbench.Exit(0);
	}

	static string Changed(EMCP_WB_ExitRequest req, WorldEditor worldEditor, WorldEditorAPI api)
	{
		if (req.expectedWorld == "")
		{
			if (api)
				return "a world is open, but the check saw none";
			if (GetGame() && GetGame().GetWorld())
				return "Play mode is running";
			return "";
		}
		if (!api || !worldEditor)
			return "no world is open, but the check saw '" + req.expectedWorld + "'";
		if (worldEditor.IsPrefabEditMode())
			return "prefab edit mode is open";
		if (api.IsGameMode())
			return "Play mode is running";
		string worldPath;
		api.GetWorldPath(worldPath);
		if (worldPath != req.expectedWorld)
			return "the open world is '" + worldPath + "', not the checked '" + req.expectedWorld + "'";
		if (api.IsDoingEditAction() || api.IsModifyingData())
			return "an edit is running";
		if (req.expectedEntities < 0)
			return "the check sent no entity count";
		int count = api.GetEditorEntityCount();
		if (count != req.expectedEntities)
			return "the world has " + count.ToString() + " entities, not the checked " + req.expectedEntities.ToString();
		return "";
	}

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_ExitRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_ExitRequest req = EMCP_WB_ExitRequest.Cast(request);
		EMCP_WB_ExitResponse resp = new EMCP_WB_ExitResponse();

		WorldEditor worldEditor = Workbench.GetModule(WorldEditor);
		WorldEditorAPI api;
		if (worldEditor)
			api = worldEditor.GetApi();

		if (req.guard)
		{
			string changed = Changed(req, worldEditor, api);
			if (changed != "")
			{
				resp.status = "error";
				resp.message = "Not exiting: " + changed + ".";
				return resp;
			}
		}

		if (req.save && worldEditor && EMCP_SaveGuard.Refusal(worldEditor) == "")
			resp.saved = worldEditor.Save();

		resp.status = "ok";
		resp.message = "Workbench is exiting";

		if (api && api.IsGameMode() && GetGame() && GetGame().GetCallqueue())
			GetGame().GetCallqueue().CallLater(DoExit, 500);
		else
			DoExit();

		return resp;
	}
}
