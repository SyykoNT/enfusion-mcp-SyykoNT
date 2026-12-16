class EMCP_WB_LayersRequest : JsonApiStruct
{
	string action;
	int subScene;
	string entityName;
	bool visible;
	string layerPath;
	string name;
	string parentPath;

	void EMCP_WB_LayersRequest()
	{
		RegV("action");
		RegV("subScene");
		RegV("entityName");
		RegV("visible");
		RegV("layerPath");
		RegV("name");
		RegV("parentPath");
		subScene = -1;
	}
}

class EMCP_WB_LayersResponse : JsonApiStruct
{
	string status;
	string message;
	string action;
	int currentSubScene;
	int layerID;
	bool layerVisible;
	bool layerLocked;
	bool layerActive;
	int layerEntityCount;
	string activeLayer;
	string layerPath;

	ref array<int> m_aLayerIDs;
	ref array<int> m_aEntityCounts;
	ref array<string> m_aLayerPaths;
	ref array<bool> m_aLocked;
	ref array<bool> m_aVisible;

	void EMCP_WB_LayersResponse()
	{
		RegV("status");
		RegV("message");
		RegV("action");
		RegV("currentSubScene");
		RegV("layerID");
		RegV("layerVisible");
		RegV("layerLocked");
		RegV("layerActive");
		RegV("layerEntityCount");
		RegV("activeLayer");
		RegV("layerPath");

		m_aLayerIDs = {};
		m_aEntityCounts = {};
		m_aLayerPaths = {};
		m_aLocked = {};
		m_aVisible = {};
	}

	override void OnPack()
	{
		if (m_aLayerIDs.Count() > 0)
		{
			StartArray("layers");
			for (int i = 0; i < m_aLayerIDs.Count(); i++)
			{
				StartObject("");
				StoreInteger("layerID", m_aLayerIDs[i]);
				StoreString("path", m_aLayerPaths[i]);
				StoreInteger("entityCount", m_aEntityCounts[i]);
				StoreBoolean("locked", m_aLocked[i]);
				StoreBoolean("visible", m_aVisible[i]);
				EndObject();
			}
			EndArray();
		}
	}
}

class EMCP_WB_Layers : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_LayersRequest();
	}

	static bool IsLayerName(string s)
	{
		if (s.Length() < 1 || s.Length() > 64)
			return false;
		for (int i = 0; i < s.Length(); i++)
		{
			int c = s.ToAscii(i);
			if (!((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95))
				return false;
		}
		return true;
	}

	protected bool HasLayer(WorldEditorAPI api, int sub, string path)
	{
		array<string> layers = {};
		api.GetSubsceneFolders(sub, layers);
		return layers.Contains(path);
	}

	protected string LayerList(WorldEditorAPI api, int sub)
	{
		array<string> layers = {};
		api.GetSubsceneFolders(sub, layers);
		string list;
		foreach (string layer : layers)
		{
			if (list != "")
				list += ", ";
			list += layer;
		}
		return list;
	}

	static bool IsLayerId(string s)
	{
		if (s.Length() < 1 || s.Length() > 9)
			return false;
		for (int i = 0; i < s.Length(); i++)
		{
			int c = s.ToAscii(i);
			if (c < 48 || c > 57)
				return false;
		}
		return true;
	}

	static string LayerChoices(WorldEditorAPI api, int sub)
	{
		array<string> folders = {};
		api.GetSubsceneFolders(sub, folders);
		string list;
		foreach (string folder : folders)
		{
			int id = api.GetSubsceneLayerId(sub, folder);
			if (api.GetSubsceneLayerPath(sub, id) != folder)
				continue;
			if (list != "")
				list += ", ";
			list += folder + " (ID " + id.ToString() + ")";
		}
		return list;
	}

	static string ResolveLayer(WorldEditorAPI api, int sub, string arg, out int layerID, out string path)
	{
		array<string> folders = {};
		api.GetSubsceneFolders(sub, folders);
		if (IsLayerId(arg))
		{
			layerID = arg.ToInt();
			path = api.GetSubsceneLayerPath(sub, layerID);
			if (path != "" && folders.Contains(path) && api.GetSubsceneLayerId(sub, path) == layerID)
				return "";
			return "Layer ID " + arg + " is not a layer of sub-scene " + sub.ToString() + ". Layers: " + LayerChoices(api, sub) + ". Nothing was changed.";
		}

		path = arg;
		layerID = -1;
		if (folders.Contains(arg))
		{
			layerID = api.GetSubsceneLayerId(sub, arg);
			if (api.GetSubsceneLayerPath(sub, layerID) == arg)
				return "";
		}
		return "Layer not found: " + arg + " in sub-scene " + sub.ToString() + ". Layers: " + LayerChoices(api, sub) + ". Nothing was changed.";
	}

	static bool IsLayerLocked(WorldEditorAPI api, int sub, int layerID)
	{
		return api.IsEntityLayerLockedHierarchy(sub, layerID);
	}

	static string LockedRefusal(WorldEditorAPI api, int sub, int layerID)
	{
		if (!IsLayerLocked(api, sub, layerID))
			return "";
		string path = api.GetSubsceneLayerPath(sub, layerID);
		if (path == "")
			path = "ID " + layerID.ToString();
		string how = "";
		if (!api.IsEntityLayerLocked(sub, layerID))
			how = " through a layer above it";
		return "Layer " + path + " is locked" + how + ". Unlock the locked layer with wb_layers toggleLock first. Nothing was changed.";
	}

	static string EntityLockedRefusal(WorldEditorAPI api, IEntitySource src)
	{
		return LockedRefusal(api, src.GetSubScene(), src.GetLayerID());
	}

	static bool IsEntityWriteAction(string action)
	{
		return action == "move" || action == "rotate" || action == "rename" || action == "reparent" || action == "setProperty" || action == "clearProperty" || action == "addArrayItem" || action == "removeArrayItem" || action == "setArray" || action == "setObjectClass";
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_LayersRequest req = EMCP_WB_LayersRequest.Cast(request);
		EMCP_WB_LayersResponse resp = new EMCP_WB_LayersResponse();
		resp.action = req.action;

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

		resp.currentSubScene = api.GetCurrentSubScene();
		int sub = req.subScene;
		if (sub < 0)
			sub = resp.currentSubScene;
		if (sub >= api.GetNumSubScenes())
		{
			resp.status = "error";
			resp.message = "subScene " + sub.ToString() + " does not exist (this world has " + api.GetNumSubScenes().ToString() + "; the edited one is " + resp.currentSubScene.ToString() + ")";
			return resp;
		}
		resp.activeLayer = api.GetActiveSubsceneLayer(sub);

		if (req.action == "list")
		{
			array<string> folders = {};
			api.GetSubsceneFolders(sub, folders);
			foreach (string folder : folders)
			{
				int folderID = api.GetSubsceneLayerId(sub, folder);
				if (api.GetSubsceneLayerPath(sub, folderID) != folder || resp.m_aLayerIDs.Contains(folderID))
					continue;
				resp.m_aLayerIDs.Insert(folderID);
				resp.m_aLayerPaths.Insert(folder);
				resp.m_aEntityCounts.Insert(0);
			}

			int entityCount = api.GetEditorEntityCount();
			int counted = 0;
			for (int i = 0; i < entityCount; i++)
			{
				IEntitySource entSrc = api.GetEditorEntity(i);
				if (!entSrc || entSrc.GetSubScene() != sub)
					continue;

				counted++;
				int lid = entSrc.GetLayerID();
				int at = resp.m_aLayerIDs.Find(lid);
				if (at < 0)
				{
					at = resp.m_aLayerIDs.Count();
					resp.m_aLayerIDs.Insert(lid);
					resp.m_aLayerPaths.Insert(api.GetSubsceneLayerPath(sub, lid));
					resp.m_aEntityCounts.Insert(0);
				}
				resp.m_aEntityCounts[at] = resp.m_aEntityCounts[at] + 1;
			}

			foreach (int rowID : resp.m_aLayerIDs)
			{
				resp.m_aLocked.Insert(IsLayerLocked(api, sub, rowID));
				resp.m_aVisible.Insert(api.IsEntityLayerVisible(sub, rowID));
			}

			resp.status = "ok";
			resp.message = "Found " + resp.m_aLayerIDs.Count().ToString() + " layers in sub-scene " + sub.ToString() + ". Entity counts cover the " + counted.ToString() + " entities of that sub-scene only (the editor holds " + entityCount.ToString() + " across all sub-scenes)";
		}
		else if (req.action == "getActive")
		{
			resp.status = "ok";
			resp.message = "Current sub-scene: " + resp.currentSubScene.ToString() + ", active layer: " + resp.activeLayer;
		}
		else if (req.action == "create")
		{
			resp.status = "error";
			if (!IsLayerName(req.name))
				resp.message = "name for create must be 1 to 64 letters, digits or '_' (it becomes the .layer file name): " + req.name;
			else if (req.parentPath != "")
				resp.message = "Nested layers are not offered: a layer created under another layer through the script API is not saved (Save() returned false and its entities were lost, live check 2026-11-02). Create a top-level layer.";
			else if (sub != resp.currentSubScene)
				resp.message = "create works only in the sub-scene being edited (" + resp.currentSubScene.ToString() + "), not in " + sub.ToString();
			else if (HasLayer(api, sub, req.name))
				resp.message = "Layer already exists: " + req.name;
			else
			{
				resp.layerPath = api.CreateSubsceneLayer(sub, req.name, "");
				if (resp.layerPath == "")
				{
					resp.message = "CreateSubsceneLayer returned no path for " + req.name;
				}
				else
				{
					resp.status = "ok";
					resp.message = "Created layer " + resp.layerPath + " in sub-scene " + sub.ToString() + " (written on the next save)";
				}
			}
		}
		else if (req.action == "setActive")
		{
			resp.status = "error";
			if (req.layerPath == "")
			{
				resp.message = "layerPath parameter required for setActive";
			}
			else if (sub != resp.currentSubScene)
			{
				resp.message = "setActive works only in the sub-scene being edited (" + resp.currentSubScene.ToString() + "), not in " + sub.ToString();
			}
			else if (!HasLayer(api, sub, req.layerPath))
			{
				resp.message = "Layer not found: " + req.layerPath + ". Layers: " + LayerList(api, sub);
			}
			else
			{
				api.SetActiveSubsceneLayer(sub, req.layerPath);
				resp.activeLayer = api.GetActiveSubsceneLayer(sub);
				resp.layerPath = req.layerPath;
				if (resp.activeLayer == req.layerPath)
				{
					resp.status = "ok";
					resp.message = "Active layer in sub-scene " + sub.ToString() + ": " + resp.activeLayer;
				}
				else
				{
					resp.message = "Active layer did not change to " + req.layerPath + ": it is " + resp.activeLayer;
				}
			}
		}
		else if (req.action == "getEntityLayer")
		{
			if (req.entityName == "")
			{
				resp.status = "error";
				resp.message = "entityName parameter required for getEntityLayer";
				return resp;
			}

			int count = api.GetEditorEntityCount();
			bool found = false;
			for (int i = 0; i < count; i++)
			{
				IEntitySource entSrc = api.GetEditorEntity(i);
				if (entSrc && entSrc.GetName() == req.entityName)
				{
					resp.layerID = entSrc.GetLayerID();
					resp.layerPath = api.GetEntitySubsceneLayer(api.GetCurrentSubScene(), entSrc);
					found = true;
					break;
				}
			}

			if (found)
			{
				resp.status = "ok";
				resp.message = "Entity '" + req.entityName + "' is on layer " + resp.layerID.ToString();
			}
			else
			{
				resp.status = "error";
				resp.message = "Entity not found: " + req.entityName;
			}
		}
		else if (req.action == "isVisible" || req.action == "getInfo" || req.action == "toggleLock")
		{
			if (req.layerPath == "")
			{
				resp.status = "error";
				resp.message = "layerPath parameter required for " + req.action + " (a layer path as list shows it, or its layer ID)";
				return resp;
			}

			int targetLayerID;
			string targetPath;
			string resolveError = ResolveLayer(api, sub, req.layerPath, targetLayerID, targetPath);
			if (resolveError != "")
			{
				resp.status = "error";
				resp.message = resolveError;
				return resp;
			}

			resp.layerID = targetLayerID;
			resp.layerPath = targetPath;
			resp.status = "ok";

			if (req.action == "toggleLock")
			{
				bool wasLocked = api.IsEntityLayerLocked(sub, targetLayerID);
				if (wasLocked)
					api.UnlockEntityLayer(sub, targetLayerID);
				else
					api.LockEntityLayer(sub, targetLayerID);

				resp.layerLocked = IsLayerLocked(api, sub, targetLayerID);
				if (wasLocked)
				{
					resp.message = "Layer " + targetPath + " unlocked";
					if (resp.layerLocked)
						resp.message = resp.message + ", but a layer above it is still locked";
				}
				else
					resp.message = "Layer " + targetPath + " locked";
				return resp;
			}

			resp.layerVisible = api.IsEntityLayerVisible(sub, targetLayerID);
			resp.layerLocked = IsLayerLocked(api, sub, targetLayerID);
			resp.message = "Layer " + targetPath + ": visible=" + resp.layerVisible.ToString() + " locked=" + resp.layerLocked.ToString();

			if (req.action == "getInfo")
			{
				int totalEntities = api.GetEditorEntityCount();
				int layerEntCount = 0;
				for (int i = 0; i < totalEntities; i++)
				{
					IEntitySource es = api.GetEditorEntity(i);
					if (es && es.GetSubScene() == sub && es.GetLayerID() == targetLayerID)
						layerEntCount++;
				}

				resp.layerEntityCount = layerEntCount;
				resp.layerActive = (resp.activeLayer == targetPath);
				resp.message = "Layer " + targetPath + ": " + layerEntCount.ToString() + " entities";
			}
		}
		else
		{
			resp.status = "error";
			resp.message = "Unknown action: " + req.action + ". Valid: list, getActive, create, setActive, getEntityLayer, isVisible, getInfo, toggleLock";
		}

		return resp;
	}
}
