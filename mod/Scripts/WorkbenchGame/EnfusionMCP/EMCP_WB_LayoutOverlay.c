class EMCP_WB_LayoutOverlayRequest : JsonApiStruct
{
	string action;
	string path;
	bool replace;

	void EMCP_WB_LayoutOverlayRequest()
	{
		RegV("action");
		RegV("path");
		RegV("replace");
	}
}

class EMCP_WB_LayoutOverlayResponse : JsonApiStruct
{
	string status;
	string message;
	int tracked;
	int removed;
	bool created;

	void EMCP_WB_LayoutOverlayResponse()
	{
		RegV("status");
		RegV("message");
		RegV("tracked");
		RegV("removed");
		RegV("created");
	}
}

class EMCP_WB_LayoutOverlay : NetApiHandler
{
	protected static const int MAX_PATH_LENGTH = 512;
	protected static const int MAX_TRACKED = 16;

	protected static ref array<Widget> s_aTracked = new array<Widget>();

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_LayoutOverlayRequest();
	}

	protected static bool IsLayoutPath(string path)
	{
		if (path.Length() < 19 || path.Get(0) != "{" || path.Get(17) != "}")
			return false;

		string hex = "0123456789abcdefABCDEF";
		for (int i = 1; i < 17; i++)
		{
			if (!hex.Contains(path.Get(i)))
				return false;
		}

		string rest = path.Substring(18, path.Length() - 18);
		if (rest.Length() > MAX_PATH_LENGTH || rest.StartsWith("/") || rest.StartsWith("\\"))
			return false;
		if (rest.Length() > 1 && rest.Get(1) == ":")
			return false;

		string lower = rest;
		lower.ToLower();
		if (!lower.EndsWith(".layout"))
			return false;

		string slashed = rest;
		slashed.Replace("\\", "/");
		array<string> parts = {};
		slashed.Split("/", parts, true);
		foreach (string part : parts)
		{
			if (part == "..")
				return false;
		}
		return true;
	}

	protected static bool IsReady()
	{
		if (GetGame() && GetGame().InPlayMode() && GetGame().GetWorld() && GetGame().GetWorkspace())
			return true;
		return false;
	}

	protected static int RemoveTracked()
	{
		int removed = 0;
		foreach (Widget widget : s_aTracked)
		{
			if (widget)
			{
				widget.RemoveFromHierarchy();
				removed++;
			}
		}
		s_aTracked.Clear();
		return removed;
	}

	protected static void DropEnded()
	{
		bool ended = !GetGame() || !GetGame().InPlayMode();
		foreach (Widget widget : s_aTracked)
		{
			if (!widget)
				ended = true;
		}
		if (ended)
			RemoveTracked();
	}

	protected EMCP_WB_LayoutOverlayResponse Done(EMCP_WB_LayoutOverlayResponse resp)
	{
		resp.tracked = s_aTracked.Count();
		return resp;
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_LayoutOverlayRequest req = EMCP_WB_LayoutOverlayRequest.Cast(request);
		EMCP_WB_LayoutOverlayResponse resp = new EMCP_WB_LayoutOverlayResponse();
		resp.status = "refused";

		DropEnded();
		if (!GetGame() || !GetGame().InPlayMode())
		{
			resp.message = "not in Play: start Play with wb_play first";
			return Done(resp);
		}

		if (!IsReady())
		{
			resp.status = "not_ready";
			resp.message = "the world is still loading";
			return Done(resp);
		}

		if (req.action == "clear")
		{
			resp.removed = RemoveTracked();
			resp.status = "ok";
			return Done(resp);
		}

		if (req.action != "show")
		{
			resp.message = "unknown action";
			return Done(resp);
		}

		if (!IsLayoutPath(req.path))
		{
			resp.message = "path refused: it must be {16 hex}, then a resource path of at most 512 characters without '..' that ends in .layout";
			return Done(resp);
		}

		if (!req.replace && s_aTracked.Count() >= MAX_TRACKED)
		{
			resp.message = "16 layouts are already shown: clear first";
			return Done(resp);
		}

		Widget root = GetGame().GetWorkspace().CreateWidgets(req.path);
		if (!root)
		{
			resp.message = "CreateWidgets returned no widget";
			return Done(resp);
		}

		if (req.replace)
			resp.removed = RemoveTracked();
		s_aTracked.Insert(root);
		resp.created = true;
		resp.status = "ok";
		return Done(resp);
	}
}
