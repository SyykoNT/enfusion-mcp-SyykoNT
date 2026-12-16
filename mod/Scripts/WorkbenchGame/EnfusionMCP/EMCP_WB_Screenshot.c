class EMCP_WB_ScreenshotRequest : JsonApiStruct
{
	string path;

	void EMCP_WB_ScreenshotRequest()
	{
		RegV("path");
	}
}

class EMCP_WB_ScreenshotResponse : JsonApiStruct
{
	string status;
	string message;
	bool gameMode;
	bool written;

	void EMCP_WB_ScreenshotResponse()
	{
		RegV("status");
		RegV("message");
		RegV("gameMode");
		RegV("written");
	}
}

class EMCP_WB_Screenshot : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_ScreenshotRequest();
	}

	protected static const string STAGING_SUFFIX = "\\.enfusion-mcp\\captures\\viewport-staging\\";

	protected bool IsAllowedPath(string path)
	{
		if (path.Length() < 3)
			return false;
		string letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
		if (!letters.Contains(path.Get(0)) || path.Get(1) != ":")
			return false;

		string slashed = path;
		slashed.Replace("\\", "/");
		if (slashed.Get(2) != "/")
			return false;
		if (slashed.Contains("//") || slashed.EndsWith("/"))
			return false;

		array<string> parts = {};
		slashed.Split("/", parts, true);
		foreach (string part : parts)
		{
			if (part == "..")
				return false;
		}

		string name = parts[parts.Count() - 1];
		if (name.Length() != 50 || !name.StartsWith("emcp-viewport-") || !name.EndsWith(".png"))
			return false;
		string hex = "0123456789abcdef";
		for (int i = 14; i < 46; i++)
		{
			if (!hex.Contains(name.Get(i)))
				return false;
		}

		string normal = slashed;
		normal.Replace("/", "\\");
		normal.ToLower();
		return normal.EndsWith(STAGING_SUFFIX + name);
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_ScreenshotRequest req = EMCP_WB_ScreenshotRequest.Cast(request);
		EMCP_WB_ScreenshotResponse resp = new EMCP_WB_ScreenshotResponse();
		resp.status = "refused";

		WorldEditor worldEditor = Workbench.GetModule(WorldEditor);
		WorldEditorAPI api;
		if (worldEditor)
			api = worldEditor.GetApi();
		if (!api)
		{
			resp.message = "World Editor is not open";
			return resp;
		}

		resp.gameMode = api.IsGameMode();
		if (!resp.gameMode)
		{
			resp.message = "Not in Play mode: start Play with wb_play first. Nothing was written.";
			return resp;
		}

		if (!IsAllowedPath(req.path))
		{
			resp.message = "Path refused: it must be an absolute Windows path without '..' or empty segments to emcp-viewport-<32 hex>.png in .enfusion-mcp\\captures\\viewport-staging. Nothing was written.";
			return resp;
		}

		if (FileIO.FileExists(req.path + ".png"))
		{
			resp.message = "File already exists: " + req.path + ".png. Nothing was written.";
			return resp;
		}

		resp.written = System.MakeScreenshot(req.path);
		if (!resp.written)
		{
			resp.message = "MakeScreenshot could not write the file";
			return resp;
		}

		resp.status = "ok";
		resp.message = "Screenshot requested";
		return resp;
	}
}
