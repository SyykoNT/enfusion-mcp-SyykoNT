class EMCP_WB_CoaPlaceRequest : JsonApiStruct
{
	string action;
	string layer;
	string lobbyGuid;
	bool names;

	void EMCP_WB_CoaPlaceRequest()
	{
		RegV("action");
		RegV("layer");
		RegV("lobbyGuid");
		RegV("names");
	}
}

class EMCP_CoaPreviewFolder
{
	string path;
	bool layer;
	bool locked;
}

class EMCP_CoaPreviewLobby
{
	string guid;
	string name;
	string position;
}

class EMCP_CoaPreviewScene
{
	int index;
	int count;
	int visited;
	bool nullIndex;
	ref array<ref EMCP_CoaPreviewFolder> folders = {};
	ref array<ref EMCP_CoaPreviewLobby> lobby = {};
	ref array<string> names = {};
}

class EMCP_WB_CoaPlaceResponse : JsonApiStruct
{
	string status;
	string message;
	string capability;
	string instanceToken;
	string worldPath;
	string absPath;
	bool gameMode;
	bool prefabEditMode;
	bool complete;
	int numScenes;
	int current;
	ref array<ref EMCP_CoaPreviewScene> scenes = {};

	void EMCP_WB_CoaPlaceResponse()
	{
		RegV("status");
		RegV("message");
		RegV("capability");
		RegV("instanceToken");
		RegV("worldPath");
		RegV("absPath");
		RegV("gameMode");
		RegV("prefabEditMode");
		RegV("complete");
		RegV("numScenes");
		RegV("current");
	}

	override void OnPack()
	{
		StartArray("scenes");
		foreach (EMCP_CoaPreviewScene scene : scenes)
		{
			StartObject("");
			StoreInteger("index", scene.index);
			StoreInteger("count", scene.count);
			StoreInteger("visited", scene.visited);
			StoreBoolean("nullIndex", scene.nullIndex);
			StartArray("folders");
			foreach (EMCP_CoaPreviewFolder folder : scene.folders)
			{
				StartObject("");
				StoreString("path", folder.path);
				StoreBoolean("layer", folder.layer);
				StoreBoolean("locked", folder.locked);
				EndObject();
			}
			EndArray();
			StartArray("lobby");
			foreach (EMCP_CoaPreviewLobby entry : scene.lobby)
			{
				StartObject("");
				StoreString("guid", entry.guid);
				StoreString("name", entry.name);
				StoreString("position", entry.position);
				EndObject();
			}
			EndArray();
			StartArray("names");
			foreach (string name : scene.names)
				StoreString("", name);
			EndArray();
			EndObject();
		}
		EndArray();
	}
}

class EMCP_WB_CoaPlace : NetApiHandler
{
	protected static string s_InstanceToken;

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_CoaPlaceRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_CoaPlaceResponse resp = new EMCP_WB_CoaPlaceResponse();
		EMCP_WB_CoaPlaceRequest req = EMCP_WB_CoaPlaceRequest.Cast(request);
		resp.status = "error";
		if (!req)
			return resp;
		if (req.action == "capabilities")
		{
			resp.status = "ok";
			resp.capability = "coa-place-1";
			return resp;
		}
		if (req.action != "context" || req.lobbyGuid.Length() != 16 || !EMCP_WB_Layers.IsLayerName(req.layer))
			return resp;

		WorldEditor editor = Workbench.GetModule(WorldEditor);
		if (!editor)
			return resp;
		WorldEditorAPI api = editor.GetApi();
		if (!api)
			return resp;
		resp.gameMode = api.IsGameMode();
		resp.prefabEditMode = editor.IsPrefabEditMode();
		string resource;
		string absolute;
		api.GetWorldPath(resource);
		if (resp.gameMode || resp.prefabEditMode || resource == "" || !Workbench.GetAbsolutePath(resource, absolute, true))
			return resp;
		resp.worldPath = resource;
		resp.absPath = absolute;
		if (s_InstanceToken == "")
			s_InstanceToken = System.GetUnixTime().ToString() + ":" + System.GetTickCount().ToString();
		resp.instanceToken = s_InstanceToken;

		resp.numScenes = api.GetNumSubScenes();
		resp.current = api.GetCurrentSubScene();
		if (resp.numScenes < 1 || resp.numScenes > 64 || resp.current < 0 || resp.current >= resp.numScenes)
			return resp;

		int total;
		for (int s = 0; s < resp.numScenes; s++)
		{
			EMCP_CoaPreviewScene scene = new EMCP_CoaPreviewScene();
			scene.index = s;
			scene.count = api.GetEntityCount(s);
			if (scene.count < 0 || scene.count > 250000 - total)
				return resp;
			total += scene.count;
			resp.scenes.Insert(scene);

			array<string> paths = {};
			api.GetSubsceneFolders(s, paths);
			if (paths.Count() > 4096)
				return resp;
			foreach (string path : paths)
			{
				EMCP_CoaPreviewFolder folder = new EMCP_CoaPreviewFolder();
				folder.path = path;
				int layerId = api.GetSubsceneLayerId(s, path);
				folder.layer = path != "" && layerId >= 0 && api.GetSubsceneLayerPath(s, layerId) == path;
				if (folder.layer)
					folder.locked = api.IsEntityLayerLockedHierarchy(s, layerId);
				scene.folders.Insert(folder);
			}

			for (int i = 0; i < scene.count; i++)
			{
				IEntitySource source = api.GetEntity(s, i);
				if (!source)
				{
					scene.nullIndex = true;
					return resp;
				}
				scene.visited++;
				string name = source.GetName();
				if (req.names)
					scene.names.Insert(name);
				BaseContainer ancestor = source.GetAncestor();
				if (!ancestor)
					continue;
				string guid = EMCP_WB_CreateEntity.GuidOf(ancestor.GetResourceName());
				guid.ToUpper();
				if (guid != "{" + req.lobbyGuid + "}")
					continue;
				EMCP_CoaPreviewLobby lobby = new EMCP_CoaPreviewLobby();
				lobby.guid = guid.Substring(1, 16);
				lobby.name = name;
				string coords;
				if (!source.Get("coords", coords) || coords == "")
					return resp;
				lobby.position = coords;
				scene.lobby.Insert(lobby);
			}
			if (api.GetEntityCount(s) != scene.count)
				return resp;
		}
		if (api.GetNumSubScenes() != resp.numScenes || api.GetCurrentSubScene() != resp.current)
			return resp;
		resp.complete = true;
		resp.status = "ok";
		return resp;
	}
}
