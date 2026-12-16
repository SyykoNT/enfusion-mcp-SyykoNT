class EMCP_WB_ListEntitiesRequest : JsonApiStruct
{
	int offset;
	int limit;
	string nameFilter;

	void EMCP_WB_ListEntitiesRequest()
	{
		RegV("offset");
		RegV("limit");
		RegV("nameFilter");
	}
}

class EMCP_WB_ListEntitiesResponse : JsonApiStruct
{
	string status;
	string message;
	int totalCount;
	int returnedCount;
	int offset;

	ref array<string> m_aNames;
	ref array<string> m_aClassNames;
	ref array<string> m_aPositions;
	ref array<int> m_aIndices;

	void EMCP_WB_ListEntitiesResponse()
	{
		RegV("status");
		RegV("message");
		RegV("totalCount");
		RegV("returnedCount");
		RegV("offset");

		m_aNames = {};
		m_aClassNames = {};
		m_aPositions = {};
		m_aIndices = {};
	}

	override void OnPack()
	{
		StartArray("entities");
		for (int i = 0; i < m_aNames.Count(); i++)
		{
			StartObject("");
			StoreString("name", m_aNames[i]);
			StoreString("className", m_aClassNames[i]);
			StoreString("position", m_aPositions[i]);
			StoreInteger("index", m_aIndices[i]);
			EndObject();
		}
		EndArray();
	}
}

class EMCP_WB_ListEntities : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_ListEntitiesRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_ListEntitiesRequest req = EMCP_WB_ListEntitiesRequest.Cast(request);
		EMCP_WB_ListEntitiesResponse resp = new EMCP_WB_ListEntitiesResponse();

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

		int entityCount = api.GetEditorEntityCount();
		int pageLimit = req.limit;
		if (pageLimit <= 0)
			pageLimit = 50;

		int pageOffset = req.offset;
		if (pageOffset < 0)
			pageOffset = 0;

		string filter = req.nameFilter;
		filter.ToLower();

		int matched = 0;
		int skipped = 0;
		resp.totalCount = 0;

		for (int i = 0; i < entityCount; i++)
		{
			IEntitySource entSrc = api.GetEditorEntity(i);
			if (!entSrc)
				continue;

			string entName = entSrc.GetName();

			if (filter != "")
			{
				string lowerName = entName;
				lowerName.ToLower();
				if (lowerName.IndexOf(filter) < 0)
					continue;
			}

			resp.totalCount++;

			if (skipped < pageOffset)
			{
				skipped++;
				continue;
			}

			if (matched >= pageLimit)
				continue;

			string className = entSrc.GetClassName();

			string posStr = "0 0 0";
			IEntity ent = api.SourceToEntity(entSrc);
			if (ent)
			{
				vector pos = ent.GetOrigin();
				posStr = pos[0].ToString() + " " + pos[1].ToString() + " " + pos[2].ToString();
			}

			resp.m_aNames.Insert(entName);
			resp.m_aClassNames.Insert(className);
			resp.m_aPositions.Insert(posStr);
			resp.m_aIndices.Insert(i);
			matched++;
		}

		resp.returnedCount = matched;
		resp.offset = pageOffset;
		resp.status = "ok";
		resp.message = "Listed " + matched.ToString() + " of " + resp.totalCount.ToString() + " entities";

		return resp;
	}
}
