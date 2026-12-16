class EMCP_WB_ReadPropsRequest : JsonApiStruct
{
	string resource;
	string path;

	void EMCP_WB_ReadPropsRequest()
	{
		RegV("resource");
		RegV("path");
	}
}

class EMCP_WB_ReadPropsResponse : JsonApiStruct
{
	string status;
	string message;
	string resource;
	string path;
	string className;
	int varCount;
	ref array<string> m_aNames;
	ref array<string> m_aValues;
	ref array<int> m_aDirect;

	void EMCP_WB_ReadPropsResponse()
	{
		m_aNames = {};
		m_aValues = {};
		m_aDirect = {};
		RegV("status");
		RegV("message");
		RegV("resource");
		RegV("path");
		RegV("className");
		RegV("varCount");
		RegV("m_aNames");
		RegV("m_aValues");
		RegV("m_aDirect");
	}
}

class EMCP_WB_ReadProps : NetApiHandler
{
	static BaseContainer FindComponent(IEntitySource entSrc, string className)
	{
		int count = entSrc.GetComponentCount();
		for (int i = 0; i < count; i++)
		{
			IEntityComponentSource comp = entSrc.GetComponent(i);
			if (comp && comp.GetClassName() == className)
				return comp;
		}
		return null;
	}

	static bool ParseSegment(string segment, out string name, out int index)
	{
		name = "";
		index = -1;

		array<ref ContainerIdPathEntry> entries = {};
		string err;
		if (!EMCP_WB_ArrayEdit.ParsePath(segment, entries, err) || entries.Count() != 1)
			return false;

		name = entries[0].PropertyName;
		index = entries[0].Index;
		return true;
	}

	static BaseContainer Navigate(BaseContainer root, string path, out string failedAt)
	{
		failedAt = "";
		if (path == "")
			return root;

		array<string> segments = {};
		path.Split("/", segments, true);

		BaseContainer current = root;
		foreach (string segment : segments)
		{
			if (!current)
				return null;

			if (segment.StartsWith("@"))
			{
				IEntitySource entSrc = IEntitySource.Cast(current);
				if (!entSrc)
				{
					failedAt = segment + " (not an entity source)";
					return null;
				}
				current = FindComponent(entSrc, segment.Substring(1, segment.Length() - 1));
				if (!current)
				{
					failedAt = segment;
					return null;
				}
				continue;
			}

			string name;
			int index;
			if (!ParseSegment(segment, name, index))
			{
				failedAt = segment + " (bad segment: use name or name[index])";
				return null;
			}

			if (index >= 0)
			{
				BaseContainerList list = current.GetObjectArray(name);
				if (!list || index >= list.Count())
				{
					failedAt = segment;
					return null;
				}
				current = list.Get(index);
			}
			else
			{
				current = current.GetObject(name);
			}

			if (!current)
			{
				failedAt = segment;
				return null;
			}
		}
		return current;
	}

	static string FloatText(float f)
	{
		for (int dec = 0; dec < 50; dec++)
		{
			string s = f.ToString(-1, dec);
			if (s.ToFloat() == f)
				return s;
		}
		return f.ToString();
	}

	static bool HasTypedRead(DataVarType varType)
	{
		return varType == DataVarType.SCALAR || varType == DataVarType.SCALAR_ARRAY || varType == DataVarType.INTEGER
			|| varType == DataVarType.FLAGS || varType == DataVarType.BOOLEAN || varType == DataVarType.STRING
			|| varType == DataVarType.RESOURCE_NAME || varType == DataVarType.VECTOR3;
	}

	static bool ReadHeldValue(BaseContainer cont, int varIndex, string varName, out string val)
	{
		DataVarType varType = cont.GetDataVarType(varIndex);

		if (varType == DataVarType.SCALAR)
		{
			float fVal;
			if (!cont.Get(varName, fVal))
				return false;
			val = FloatText(fVal);
			return true;
		}

		if (varType == DataVarType.SCALAR_ARRAY)
		{
			array<float> aVal = {};
			if (!cont.Get(varName, aVal))
				return false;
			val = "";
			foreach (int i, float item : aVal)
			{
				if (i > 0)
					val += ",";
				val += FloatText(item);
			}
			return true;
		}

		if (varType == DataVarType.INTEGER || varType == DataVarType.FLAGS)
		{
			int nVal;
			if (!cont.Get(varName, nVal))
				return false;
			val = nVal.ToString();
			if (varType != DataVarType.INTEGER)
				return true;

			array<string> names = {};
			array<int> values = {};
			cont.GetEnumValues(varIndex, names, values);
			int at = values.Find(nVal);
			if (at >= 0 && at < names.Count())
				val = names[at] + " (" + val + ")";
			return true;
		}

		if (varType == DataVarType.BOOLEAN)
		{
			bool bVal;
			if (!cont.Get(varName, bVal))
				return false;
			if (bVal)
				val = "true";
			else
				val = "false";
			return true;
		}

		if (varType == DataVarType.STRING || varType == DataVarType.RESOURCE_NAME)
			return cont.Get(varName, val);

		if (varType == DataVarType.VECTOR3)
		{
			vector vVal;
			if (!cont.Get(varName, vVal))
				return false;
			val = FloatText(vVal[0]) + " " + FloatText(vVal[1]) + " " + FloatText(vVal[2]);
			return true;
		}

		return cont.GetDefaultAsString(varName, val);
	}

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_ReadPropsRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_ReadPropsRequest req = EMCP_WB_ReadPropsRequest.Cast(request);
		EMCP_WB_ReadPropsResponse resp = new EMCP_WB_ReadPropsResponse();
		resp.resource = req.resource;
		resp.path = req.path;
		resp.varCount = 0;

		if (req.resource == "")
		{
			resp.status = "error";
			resp.message = "resource is required";
			return resp;
		}

		Resource res = BaseContainerTools.LoadContainer(req.resource);
		if (!res || !res.IsValid())
		{
			resp.status = "error";
			resp.message = "Could not load resource: " + req.resource;
			return resp;
		}

		BaseContainer root = res.GetResource().ToBaseContainer();
		if (!root)
		{
			resp.status = "error";
			resp.message = "Resource has no BaseContainer: " + req.resource;
			return resp;
		}

		string failedAt;
		BaseContainer target = Navigate(root, req.path, failedAt);
		if (!target)
		{
			resp.status = "error";
			resp.message = "Path not found at segment: " + failedAt;
			return resp;
		}

		resp.className = target.GetClassName();

		BaseContainer parentTarget = null;
		BaseContainer parentRoot = root.GetAncestor();
		if (parentRoot)
		{
			string parentFailedAt;
			parentTarget = Navigate(parentRoot, req.path, parentFailedAt);
		}

		int numVars = target.GetNumVars();
		for (int v = 0; v < numVars; v++)
		{
			string varName = target.GetVarName(v);
			string val;
			if (!ReadHeldValue(target, v, varName, val))
				continue;

			bool direct = target.IsVariableSetDirectly(varName);
			if (direct && parentTarget && HasTypedRead(target.GetDataVarType(v)))
			{
				int parentIndex = parentTarget.GetVarIndex(varName);
				string parentVal;
				if (parentIndex >= 0 && ReadHeldValue(parentTarget, parentIndex, varName, parentVal) && parentVal == val)
					direct = false;
			}

			resp.m_aNames.Insert(varName);
			resp.m_aValues.Insert(val);
			if (direct)
				resp.m_aDirect.Insert(1);
			else
				resp.m_aDirect.Insert(0);
		}

		resp.varCount = resp.m_aNames.Count();
		resp.status = "ok";
		resp.message = "Read " + resp.varCount.ToString() + " properties from " + resp.className;
		return resp;
	}
}
