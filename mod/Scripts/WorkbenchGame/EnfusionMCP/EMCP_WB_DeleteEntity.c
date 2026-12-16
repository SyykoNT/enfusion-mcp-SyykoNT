class EMCP_WB_DeleteEntityRequest : JsonApiStruct
{
	string name;
	string keepName;
	string expectedWorld;
	string expectedPosition;

	void EMCP_WB_DeleteEntityRequest()
	{
		RegV("name");
		RegV("keepName");
		RegV("expectedWorld");
		RegV("expectedPosition");
	}
}

class EMCP_WB_DeleteEntityResponse : JsonApiStruct
{
	string status;
	string message;
	string deletedName;
	string deletedClass;
	string keptName;

	void EMCP_WB_DeleteEntityResponse()
	{
		RegV("status");
		RegV("message");
		RegV("deletedName");
		RegV("deletedClass");
		RegV("keptName");
	}
}

class EMCP_WB_DeleteEntity : NetApiHandler
{
	static IEntitySource FindEntityByName(WorldEditorAPI api, string name)
	{
		int count = api.GetEditorEntityCount();
		for (int i = 0; i < count; i++)
		{
			IEntitySource candidate = api.GetEditorEntity(i);
			if (candidate && candidate.GetName() == name)
				return candidate;
		}
		return null;
	}

	static string Unsafe(WorldEditorAPI api, IEntitySource entSrc, EMCP_WB_DeleteEntityRequest req)
	{
		if (api.IsGameMode())
			return "Play mode is running";
		string worldPath;
		api.GetWorldPath(worldPath);
		if (worldPath != req.expectedWorld)
			return "the open world is '" + worldPath + "', not '" + req.expectedWorld + "'";
		IEntitySource kept = FindEntityByName(api, req.keepName);
		if (!kept || kept == entSrc)
			return "'" + req.keepName + "' is not in the world";
		if (kept.GetSubScene() != entSrc.GetSubScene() || kept.GetLayerID() != entSrc.GetLayerID())
			return "'" + req.keepName + "' is not on the layer of '" + req.name + "'";
		if (entSrc.GetParent() || kept.GetParent())
			return "'" + req.name + "' or '" + req.keepName + "' has a parent";
		if (entSrc.GetNumChildren() > 0)
			return "'" + req.name + "' has child entities";
		vector expected = req.expectedPosition.ToVector();
		vector at;
		vector copyAt;
		if (!entSrc.Get("coords", at) || !kept.Get("coords", copyAt))
			return "the positions could not be read";
		if (vector.Distance(at, expected) > 0.01 || vector.Distance(copyAt, expected) > 0.01)
			return "'" + req.name + "' or '" + req.keepName + "' is not at the checked position " + req.expectedPosition;
		return "";
	}

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_DeleteEntityRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_DeleteEntityRequest req = EMCP_WB_DeleteEntityRequest.Cast(request);
		EMCP_WB_DeleteEntityResponse resp = new EMCP_WB_DeleteEntityResponse();

		if (req.name == "")
		{
			resp.status = "error";
			resp.message = "name parameter required";
			return resp;
		}

		WorldEditor worldEditor = Workbench.GetModule(WorldEditor);
		if (!worldEditor)
		{
			resp.status = "error";
			resp.message = "WorldEditor module not available";
			return resp;
		}

		WorldEditorAPI api = worldEditor.GetApi();
		if (!api)
		{
			resp.status = "error";
			resp.message = "WorldEditorAPI not available";
			return resp;
		}

		IEntitySource entSrc = FindEntityByName(api, req.name);
		if (!entSrc)
		{
			resp.status = "error";
			resp.message = "Entity not found: " + req.name;
			return resp;
		}

		if (req.keepName != "")
		{
			string refusal = Unsafe(api, entSrc, req);
			if (refusal != "")
			{
				resp.status = "error";
				resp.message = "Not deleted: " + refusal + ".";
				return resp;
			}
			resp.keptName = req.keepName;
		}

		resp.deletedName = entSrc.GetName();
		resp.deletedClass = entSrc.GetClassName();

		api.BeginEntityAction("CC: Delete entity");
		bool deleted = api.DeleteEntity(entSrc);
		api.EndEntityAction();

		if (deleted)
		{
			resp.status = "ok";
			resp.message = "Entity deleted: " + resp.deletedName;
		}
		else
		{
			resp.status = "error";
			resp.message = "DeleteEntity returned false for: " + resp.deletedName;
		}

		return resp;
	}
}
