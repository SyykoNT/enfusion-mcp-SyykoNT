class EMCP_WB_CreateEntityRequest : JsonApiStruct
{
	string prefab;
	string position;
	string rotation;
	string name;
	int layerID;
	string layerPath;

	void EMCP_WB_CreateEntityRequest()
	{
		RegV("prefab");
		RegV("position");
		RegV("rotation");
		RegV("name");
		RegV("layerID");
		RegV("layerPath");
		layerID = -1;
	}
}

class EMCP_WB_CreateEntityResponse : JsonApiStruct
{
	string status;
	string message;
	string entityName;
	string entityClass;
	string position;
	string layerPath;
	string ancestor;

	void EMCP_WB_CreateEntityResponse()
	{
		RegV("status");
		RegV("message");
		RegV("entityName");
		RegV("entityClass");
		RegV("position");
		RegV("layerPath");
		RegV("ancestor");
	}
}

class EMCP_WB_CreateEntity : NetApiHandler
{
	static vector ParseVectorString(string str)
	{
		vector result = "0 0 0";
		if (str == "")
			return result;

		array<string> parts = {};
		str.Split(" ", parts, true);
		if (parts.Count() >= 3)
		{
			result[0] = parts[0].ToFloat();
			result[1] = parts[1].ToFloat();
			result[2] = parts[2].ToFloat();
		}
		return result;
	}

	static string GuidOf(string resourceName)
	{
		if (!resourceName.StartsWith("{"))
			return "";

		int closePos = resourceName.IndexOf("}");
		if (closePos < 1)
			return "";

		return resourceName.Substring(0, closePos + 1);
	}

	static string PathOf(string resourceName)
	{
		int guidLength = GuidOf(resourceName).Length();
		return resourceName.Substring(guidLength, resourceName.Length() - guidLength);
	}

	static string LoadedName(string name)
	{
		if (name == "")
			return "";

		ResourceName resourceName = name;
		Resource loaded = Resource.Load(resourceName);
		if (!loaded || !loaded.IsValid())
			return "";

		BaseResourceObject loadedObject = loaded.GetResource();
		if (!loadedObject)
			return "";

		return loadedObject.GetResourceName();
	}

	static string LoadedNameOfPath(string path)
	{
		ResourceName named = Workbench.GetResourceName(path);
		string loaded = LoadedName(named);
		if (loaded == "")
			loaded = LoadedName(path);
		return loaded;
	}

	static bool SameResource(string a, string b)
	{
		string guidA = GuidOf(a);
		string guidB = GuidOf(b);
		if (guidA != "" && guidB != "")
		{
			guidA.ToLower();
			guidB.ToLower();
			return guidA == guidB;
		}

		string pathA = PathOf(a);
		string pathB = PathOf(b);
		pathA.Replace("\\", "/");
		pathB.Replace("\\", "/");
		pathA.ToLower();
		pathB.ToLower();
		return pathA != "" && pathA == pathB;
	}

	static string ResolvedText(string loadedName)
	{
		if (loadedName == "")
			return "nothing";
		return "'" + loadedName + "'";
	}

	static string PrefabRefusal(string prefab)
	{
		string guid = GuidOf(prefab);
		string path = PathOf(prefab);
		if (guid == "" || path == "")
			return "";

		string byGuid = LoadedName(guid);
		string byPath = LoadedNameOfPath(path);
		if (byGuid != "" && byPath != "" && SameResource(byGuid, byPath))
			return "";

		return "The prefab GUID and path name different resources. GUID " + guid + " resolves to " + ResolvedText(byGuid) + "; path '" + path + "' resolves to " + ResolvedText(byPath) + ". Nothing was created.";
	}

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_CreateEntityRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_CreateEntityRequest req = EMCP_WB_CreateEntityRequest.Cast(request);
		EMCP_WB_CreateEntityResponse resp = new EMCP_WB_CreateEntityResponse();

		if (req.prefab == "")
		{
			resp.status = "error";
			resp.message = "prefab parameter required (resource path, e.g. '{GUID}Prefabs/Entity.et')";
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
			resp.message = "WorldEditorAPI not available (in game mode?)";
			return resp;
		}

		vector pos = ParseVectorString(req.position);
		vector rot = ParseVectorString(req.rotation);

		int subScene = api.GetCurrentSubScene();
		int targetLayer = req.layerID;
		if (req.layerPath != "")
		{
			array<string> layers = {};
			api.GetSubsceneFolders(subScene, layers);
			if (!layers.Contains(req.layerPath))
			{
				string list;
				foreach (string layer : layers)
				{
					if (list != "")
						list += ", ";
					list += layer;
				}
				resp.status = "error";
				resp.message = "Layer not found: " + req.layerPath + ". Layers: " + list;
				return resp;
			}
			targetLayer = api.GetSubsceneLayerId(subScene, req.layerPath);
		}
		else if (targetLayer < 0)
			targetLayer = api.GetCurrentEntityLayerId();

		string lockedText = EMCP_WB_Layers.LockedRefusal(api, subScene, targetLayer);
		if (lockedText != "")
		{
			resp.status = "error";
			resp.message = lockedText;
			return resp;
		}

		string prefabText = PrefabRefusal(req.prefab);
		if (prefabText != "")
		{
			resp.status = "error";
			resp.message = prefabText;
			return resp;
		}

		string entityName = req.name;

		api.BeginEntityAction("CC: Create entity from prefab");

		IEntitySource entSrc = api.CreateEntity(req.prefab, entityName, targetLayer, null, pos, rot);

		if (!entSrc)
		{
			api.EndEntityAction();
			resp.status = "error";
			resp.message = "CreateEntity returned null. Check prefab path: " + req.prefab;
			return resp;
		}

		if (entityName != "" && entSrc.GetName() != entityName)
		{
			api.RenameEntity(entSrc, entityName);
		}

		string ancestorName;
		BaseContainer ancestor = entSrc.GetAncestor();
		if (ancestor)
			ancestorName = ancestor.GetResourceName();

		string requestedGuid = GuidOf(req.prefab);
		string ancestorGuid = GuidOf(ancestorName);
		string requestedLower = requestedGuid;
		string ancestorLower = ancestorGuid;
		requestedLower.ToLower();
		ancestorLower.ToLower();
		if (requestedGuid != "" && ancestorGuid != "" && requestedLower != ancestorLower)
		{
			api.DeleteEntity(entSrc);
			api.EndEntityAction();
			resp.status = "error";
			resp.message = "The new entity's ancestor is '" + ancestorName + "', which carries a different GUID than the requested " + requestedGuid + ". The entity was removed.";
			return resp;
		}

		api.EndEntityAction();

		resp.entityName = entSrc.GetName();
		resp.entityClass = entSrc.GetClassName();
		resp.layerPath = api.GetEntitySubsceneLayer(subScene, entSrc);
		resp.position = pos[0].ToString() + " " + pos[1].ToString() + " " + pos[2].ToString();
		resp.ancestor = ancestorName;
		resp.status = "ok";
		resp.message = "Entity created from prefab: " + req.prefab;
		if (ancestorName != "")
			resp.message = resp.message + ". Ancestor used: " + ancestorName;

		return resp;
	}
}
