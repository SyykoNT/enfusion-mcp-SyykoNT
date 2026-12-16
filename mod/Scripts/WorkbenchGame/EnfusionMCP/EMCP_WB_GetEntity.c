class EMCP_WB_GetEntityRequest : JsonApiStruct
{
	string name;
	int index;

	void EMCP_WB_GetEntityRequest()
	{
		RegV("name");
		RegV("index");
		index = -1;
	}
}

class EMCP_WB_GetEntityResponse : JsonApiStruct
{
	string status;
	string message;
	string name;
	string className;
	string position;
	string rotation;
	int componentCount;
	int layerID;
	int subScene;
	int varCount;

	ref array<string> m_aVarNames;
	ref array<string> m_aVarValues;
	ref array<string> m_aVarOrigins;
	ref array<int> m_aVarByFlag;
	ref array<string> m_aComponentClasses;

	void EMCP_WB_GetEntityResponse()
	{
		RegV("status");
		RegV("message");
		RegV("name");
		RegV("className");
		RegV("position");
		RegV("rotation");
		RegV("componentCount");
		RegV("layerID");
		RegV("subScene");
		RegV("varCount");

		m_aVarNames = {};
		m_aVarValues = {};
		m_aVarOrigins = {};
		m_aVarByFlag = {};
		m_aComponentClasses = {};
	}

	override void OnPack()
	{
		StartArray("properties");
		for (int i = 0; i < m_aVarNames.Count(); i++)
		{
			StartObject("");
			StoreString("name", m_aVarNames[i]);
			StoreString("value", m_aVarValues[i]);
			StoreString("origin", m_aVarOrigins[i]);
			StoreInteger("byFlag", m_aVarByFlag[i]);
			EndObject();
		}
		EndArray();

		StartArray("components");
		for (int i = 0; i < m_aComponentClasses.Count(); i++)
		{
			StartObject("");
			StoreString("className", m_aComponentClasses[i]);
			StoreInteger("index", i);
			EndObject();
		}
		EndArray();
	}
}

class EMCP_WB_GetEntity : NetApiHandler
{
	static string HeldValueText(BaseContainer cont, int varIndex, string varName)
	{
		DataVarType varType = cont.GetDataVarType(varIndex);
		if (EMCP_WB_ReadProps.HasTypedRead(varType))
		{
			string val;
			if (EMCP_WB_ReadProps.ReadHeldValue(cont, varIndex, varName, val))
				return val;
			return "(no value)";
		}

		return "(not read: " + typename.EnumToString(DataVarType, varType) + ")";
	}

	static int OriginLevel(array<BaseContainer> conts, int varIndex, string varName, out bool byFlag)
	{
		BaseContainer cont = conts[0];
		DataVarType varType = cont.GetDataVarType(varIndex);
		string val;
		byFlag = true;
		if (EMCP_WB_ReadProps.HasTypedRead(varType) && EMCP_WB_ReadProps.ReadHeldValue(cont, varIndex, varName, val))
			byFlag = false;

		if (byFlag)
		{
			for (int i = 0; i < conts.Count(); i++)
			{
				if (conts[i].IsVariableSetDirectly(varName))
					return i;
			}
			return -1;
		}

		int top = conts.Count() - 1;
		for (int lvl = 0; lvl < top; lvl++)
		{
			BaseContainer up = conts[lvl + 1];
			int upIndex = up.GetVarIndex(varName);
			string upVal;
			if (upIndex < 0 || up.GetDataVarType(upIndex) != varType || !EMCP_WB_ReadProps.ReadHeldValue(up, upIndex, varName, upVal))
			{
				top = lvl;
				break;
			}
			if (upVal != val)
				return lvl;
		}

		if (conts[top].IsVariableSetDirectly(varName))
			return top;
		return -1;
	}

	static string LevelName(array<BaseContainer> levels, BaseContainer cont, int lvl)
	{
		for (int j = levels.Count() - 1; j >= 0; j--)
		{
			bool held = levels[j] == cont;
			IEntitySource ent = IEntitySource.Cast(levels[j]);
			for (int k = 0; !held && ent && k < ent.GetComponentCount(); k++)
			{
				BaseContainer comp = ent.GetComponent(k);
				if (comp == cont)
					held = true;
			}
			if (!held)
				continue;
			if (j == 0)
				return "instance";
			string holder = levels[j].GetResourceName();
			if (holder.EndsWith(".et") || holder.EndsWith(".ct"))
				return "prefab " + holder;
			break;
		}

		string res = cont.GetResourceName();
		if (res == "")
			return "chain level " + lvl.ToString() + ", no resource name";
		if (!res.EndsWith(".et") && !res.EndsWith(".ct"))
			return "chain level " + lvl.ToString() + ", not a .et or .ct: " + res;
		return "prefab " + res;
	}

	static void AddRows(EMCP_WB_GetEntityResponse resp, array<BaseContainer> levels, array<BaseContainer> conts, string prefix)
	{
		array<string> names = {};
		for (int i = 0; i < conts.Count(); i++)
			names.Insert(LevelName(levels, conts[i], i));

		BaseContainer cont = conts[0];
		int numVars = cont.GetNumVars();
		resp.varCount += numVars;
		for (int v = 0; v < numVars && v < 50 && resp.m_aVarNames.Count() < 200; v++)
		{
			string varName = cont.GetVarName(v);
			bool byFlag;
			int lvl = OriginLevel(conts, v, varName, byFlag);
			resp.m_aVarNames.Insert(prefix + varName);
			resp.m_aVarValues.Insert(HeldValueText(cont, v, varName));
			if (lvl < 0)
				resp.m_aVarOrigins.Insert("default");
			else
				resp.m_aVarOrigins.Insert(names[lvl]);
			if (byFlag)
				resp.m_aVarByFlag.Insert(1);
			else
				resp.m_aVarByFlag.Insert(0);
		}
	}

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_GetEntityRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_GetEntityRequest req = EMCP_WB_GetEntityRequest.Cast(request);
		EMCP_WB_GetEntityResponse resp = new EMCP_WB_GetEntityResponse();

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

		IEntitySource entSrc = null;

		if (req.name != "")
		{
			int count = api.GetEditorEntityCount();
			for (int i = 0; i < count; i++)
			{
				IEntitySource candidate = api.GetEditorEntity(i);
				if (candidate && candidate.GetName() == req.name)
				{
					entSrc = candidate;
					break;
				}
			}

			if (!entSrc)
			{
				resp.status = "error";
				resp.message = "Entity not found with name: " + req.name;
				return resp;
			}
		}
		else if (req.index >= 0)
		{
			int count = api.GetEditorEntityCount();
			if (req.index >= count)
			{
				resp.status = "error";
				resp.message = "Index " + req.index.ToString() + " out of range (count: " + count.ToString() + ")";
				return resp;
			}
			entSrc = api.GetEditorEntity(req.index);
			if (!entSrc)
			{
				resp.status = "error";
				resp.message = "Entity at index " + req.index.ToString() + " is null";
				return resp;
			}
		}
		else
		{
			resp.status = "error";
			resp.message = "Provide either name or index (>= 0)";
			return resp;
		}

		resp.name = entSrc.GetName();
		resp.className = entSrc.GetClassName();
		resp.componentCount = entSrc.GetComponentCount();
		resp.layerID = entSrc.GetLayerID();
		resp.subScene = entSrc.GetSubScene();

		IEntity ent = api.SourceToEntity(entSrc);
		if (ent)
		{
			vector pos = ent.GetOrigin();
			resp.position = pos[0].ToString() + " " + pos[1].ToString() + " " + pos[2].ToString();

			vector angles = ent.GetAngles();
			resp.rotation = angles[0].ToString() + " " + angles[1].ToString() + " " + angles[2].ToString();
		}
		else
		{
			resp.position = "0 0 0";
			resp.rotation = "0 0 0";
		}

		array<BaseContainer> levels = {};
		BaseContainer lvlCont = entSrc;
		while (lvlCont && levels.Count() < 32)
		{
			levels.Insert(lvlCont);
			lvlCont = lvlCont.GetAncestor();
		}

		resp.varCount = 0;
		AddRows(resp, levels, levels, "");

		for (int c = 0; c < resp.componentCount; c++)
		{
			IEntityComponentSource compSrc = entSrc.GetComponent(c);
			if (!compSrc)
			{
				resp.m_aComponentClasses.Insert("null");
				continue;
			}
			string compClass = compSrc.GetClassName();
			resp.m_aComponentClasses.Insert(compClass);

			array<BaseContainer> conts = {};
			BaseContainer compLvl = compSrc;
			while (compLvl && conts.Count() < 32)
			{
				conts.Insert(compLvl);
				compLvl = compLvl.GetAncestor();
			}

			int nth = 0;
			for (int k = 0; k < c; k++)
			{
				IEntityComponentSource other = entSrc.GetComponent(k);
				if (other && other.GetClassName() == compClass)
					nth++;
			}
			string prefix = compClass + ".";
			if (nth > 0)
				prefix = compClass + "[" + nth.ToString() + "].";
			AddRows(resp, levels, conts, prefix);
		}

		resp.status = "ok";
		resp.message = "Entity details retrieved";
		return resp;
	}
}
