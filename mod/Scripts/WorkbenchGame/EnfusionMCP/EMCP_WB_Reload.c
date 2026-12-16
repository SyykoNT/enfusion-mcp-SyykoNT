class EMCP_WB_ReloadRequest : JsonApiStruct
{
	string target;

	void EMCP_WB_ReloadRequest()
	{
		RegV("target");
	}
}

class EMCP_WB_ReloadResponse : JsonApiStruct
{
	string status;
	string message;

	void EMCP_WB_ReloadResponse()
	{
		RegV("status");
		RegV("message");
	}
}

class EMCP_WB_Reload : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_ReloadRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_ReloadRequest req = EMCP_WB_ReloadRequest.Cast(request);
		EMCP_WB_ReloadResponse resp = new EMCP_WB_ReloadResponse();

		string target = req.target;
		if (target == "")
			target = "scripts";

		array<string> results = {};

		if (target == "scripts" || target == "both")
		{
			ScriptEditor scriptEditor = Workbench.GetModule(ScriptEditor);
			if (scriptEditor)
			{
				array<string> menuPath = {};
				bool compiled = false;

				menuPath.Insert("Script");
				menuPath.Insert("Compile");
				compiled = scriptEditor.ExecuteAction(menuPath);

				if (!compiled)
				{
					menuPath.Clear();
					menuPath.Insert("Build");
					menuPath.Insert("Compile All");
					compiled = scriptEditor.ExecuteAction(menuPath);
				}

				if (!compiled)
				{
					menuPath.Clear();
					menuPath.Insert("Script");
					menuPath.Insert("Compile All");
					compiled = scriptEditor.ExecuteAction(menuPath);
				}

				if (!compiled)
				{
					WorldEditor worldEditor = Workbench.GetModule(WorldEditor);
					if (worldEditor)
					{
						menuPath.Clear();
						menuPath.Insert("Plugins");
						menuPath.Insert("Reload Scripts");
						compiled = worldEditor.ExecuteAction(menuPath);
					}
				}

				results.Insert("Scripts: compilation triggered (ExecuteAction=" + compiled.ToString() + ")");
			}
			else
			{
				results.Insert("Scripts: ScriptEditor module not available");
			}
		}

		if (target == "plugins" || target == "both")
		{
			ResourceManager resMgr = Workbench.GetModule(ResourceManager);
			if (resMgr)
			{
				array<string> menuPath = {};
				menuPath.Insert("Plugins");
				menuPath.Insert("Reload");
				bool result = resMgr.ExecuteAction(menuPath);
				results.Insert("Plugins: reload triggered (ExecuteAction=" + result.ToString() + ")");
			}
			else
			{
				results.Insert("Plugins: ResourceManager module not available");
			}
		}

		resp.status = "ok";
		string msg = "";
		for (int i = 0; i < results.Count(); i++)
		{
			if (i > 0)
				msg = msg + " | ";
			msg = msg + results[i];
		}
		resp.message = msg;

		return resp;
	}
}
