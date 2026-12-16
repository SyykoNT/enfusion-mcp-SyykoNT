class EMCP_WB_ModifyEntityRequest : JsonApiStruct
{
	string name;
	string action;
	string value;
	string propertyPath;
	string propertyKey;
	int    memberIndex;

	void EMCP_WB_ModifyEntityRequest()
	{
		memberIndex = -1;
		RegV("name");
		RegV("action");
		RegV("value");
		RegV("propertyPath");
		RegV("propertyKey");
		RegV("memberIndex");
	}
}

class EMCP_WB_EntityProperty
{
	string m_sName;
	string m_sType;
	string m_sValue;
}

class EMCP_WB_ModifyEntityResponse : JsonApiStruct
{
	string status;
	string message;
	string entityName;
	string action;
	ref array<ref EMCP_WB_EntityProperty> m_aProperties;

	void EMCP_WB_ModifyEntityResponse()
	{
		RegV("status");
		RegV("message");
		RegV("entityName");
		RegV("action");
		m_aProperties = {};
	}

	override void OnPack()
	{
		if (m_aProperties.Count() > 0)
		{
			StartArray("properties");
			for (int i = 0; i < m_aProperties.Count(); i++)
			{
				EMCP_WB_EntityProperty p = m_aProperties[i];
				StartObject("");
				StoreString("name", p.m_sName);
				StoreString("type", p.m_sType);
				StoreString("value", p.m_sValue);
				EndObject();
			}
			EndArray();
		}
	}
}

class EMCP_WB_ModifyEntity : NetApiHandler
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

	static array<ref ContainerIdPathEntry> BuildPathEntries(string propertyPath, out string err)
	{
		err = "";
		if (propertyPath == "")
			return null;

		array<ref ContainerIdPathEntry> pathEntries = {};
		if (!EMCP_WB_ArrayEdit.ParsePath(propertyPath, pathEntries, err))
			return null;
		return pathEntries;
	}

	static string EnumRefusal(IEntitySource entSrc, string propertyPath, string key, string value, out string note)
	{
		note = "";
		BaseContainer cont = entSrc;
		if (propertyPath != "")
		{
			string navPath = "@" + propertyPath;
			navPath.Replace(".", "/");
			string failedAt;
			cont = EMCP_WB_ReadProps.Navigate(entSrc, navPath, failedAt);
			if (!cont)
				return "";
		}

		int numVars = cont.GetNumVars();
		for (int v = 0; v < numVars; v++)
		{
			if (cont.GetVarName(v) != key)
				continue;

			if (cont.GetDataVarType(v) == DataVarType.STRING)
			{
				array<string> textNames = {};
				array<int> textValues = {};
				cont.GetEnumValues(v, textNames, textValues);
				if (textNames.Count() == 0)
				{
					note = "Stored as text without a list check: the engine gave no value list for '" + key + "'.";
					return "";
				}
				if (textNames.Contains(value))
					return "";

				string textList;
				foreach (string textName : textNames)
				{
					if (textList != "")
						textList += ", ";
					textList += textName;
				}
				return "'" + value + "' is not a value of text property '" + key + "'. Valid: " + textList + ". Nothing was changed.";
			}

			if (cont.GetDataVarType(v) != DataVarType.INTEGER)
				return "";

			return IntegerRefusal(cont, v, key, value);
		}
		return "";
	}

	static string IntegerRefusal(BaseContainer cont, int v, string key, string value)
	{
		array<string> names = {};
		array<int> values = {};
		cont.GetEnumValues(v, names, values);
		if (names.Contains(value))
			return "";

		if (EMCP_WB_Prefabs.IsNumber(value, false))
		{
			if (names.Count() == 0)
				return "";
			int number = value.ToInt();
			if (number.ToString() == value && values.Contains(number))
				return "";
		}
		if (names.Count() == 0)
			return "Value '" + value + "' is not an integer for " + key + ". Nothing was changed.";

		string list;
		foreach (string enumName : names)
		{
			if (list != "")
				list += ", ";
			list += enumName;
		}
		return "'" + value + "' is not a value of enum property '" + key + "'. Valid: " + list + ". Nothing was changed.";
	}

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_ModifyEntityRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_ModifyEntityRequest req = EMCP_WB_ModifyEntityRequest.Cast(request);
		EMCP_WB_ModifyEntityResponse resp = new EMCP_WB_ModifyEntityResponse();
		resp.action = req.action;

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

		resp.entityName = entSrc.GetName();

		string lockedText = EMCP_WB_Layers.EntityLockedRefusal(api, entSrc);
		if (lockedText != "" && EMCP_WB_Layers.IsEntityWriteAction(req.action))
		{
			resp.status = "error";
			resp.message = lockedText;
			return resp;
		}

		if (req.action == "move")
		{
			vector pos = ParseVectorString(req.value);
			IEntity ent = api.SourceToEntity(entSrc);
			if (!ent)
			{
				resp.status = "error";
				resp.message = "Cannot get runtime entity for transform update";
				return resp;
			}

			api.BeginEntityAction("Move entity via NetAPI");

			BaseContainer entContainer = entSrc.ToBaseContainer();
			if (entContainer)
			{
				api.SetVariableValue(entContainer, null, "coords", req.value);
			}

			api.EndEntityAction();
			resp.status = "ok";
			resp.message = "Entity moved to " + req.value;
		}
		else if (req.action == "rotate")
		{
			IEntity ent = api.SourceToEntity(entSrc);
			if (!ent)
			{
				resp.status = "error";
				resp.message = "Cannot get runtime entity for rotation update";
				return resp;
			}

			api.BeginEntityAction("Rotate entity via NetAPI");
			bool rotated = api.SetVariableValue(entSrc, null, "angles", req.value);
			api.EndEntityAction();

			if (rotated)
			{
				resp.status = "ok";
				resp.message = "Entity rotated to " + req.value;
			}
			else
			{
				resp.status = "error";
				resp.message = "SetVariableValue returned false for angles: " + req.value;
			}
		}
		else if (req.action == "rename")
		{
			if (req.value == "")
			{
				resp.status = "error";
				resp.message = "value parameter required for rename (new name)";
				return resp;
			}

			api.BeginEntityAction("Rename entity via NetAPI");
			bool renamed = api.RenameEntity(entSrc, req.value);
			api.EndEntityAction();

			if (renamed)
			{
				resp.status = "ok";
				resp.message = "Entity renamed to: " + req.value;
			}
			else
			{
				resp.status = "error";
				resp.message = "RenameEntity returned false";
			}
		}
		else if (req.action == "reparent")
		{
			if (req.value == "")
			{
				resp.status = "error";
				resp.message = "value parameter required for reparent (parent entity name)";
				return resp;
			}

			IEntitySource parentSrc = FindEntityByName(api, req.value);
			if (!parentSrc)
			{
				resp.status = "error";
				resp.message = "Parent entity not found: " + req.value;
				return resp;
			}

			api.BeginEntityAction("Reparent entity via NetAPI");
			api.ParentEntity(parentSrc, entSrc, false);
			api.EndEntityAction();

			resp.status = "ok";
			resp.message = "Entity reparented to: " + req.value;
		}
		else if (req.action == "setProperty")
		{
			if (req.propertyKey == "")
			{
				resp.status = "error";
				resp.message = "propertyKey parameter required for setProperty";
				return resp;
			}

			string pathErr;
			array<ref ContainerIdPathEntry> pathEntries = BuildPathEntries(req.propertyPath, pathErr);
			if (pathErr != "")
			{
				resp.status = "error";
				resp.message = pathErr;
				return resp;
			}

			string listNote;
			string enumRefusal = EnumRefusal(entSrc, req.propertyPath, req.propertyKey, req.value, listNote);
			if (enumRefusal != "")
			{
				resp.status = "error";
				resp.message = enumRefusal;
				return resp;
			}

			api.BeginEntityAction("Set property via NetAPI");
			bool result = api.SetVariableValue(entSrc, pathEntries, req.propertyKey, req.value);
			api.EndEntityAction();

			if (result)
			{
				resp.status = "ok";
				resp.message = "Property '" + req.propertyKey + "' set to '" + req.value + "'";
				if (listNote != "")
					resp.message = resp.message + ". " + listNote;
			}
			else
			{
				resp.status = "error";
				resp.message = "SetVariableValue returned false for key: " + req.propertyKey;
			}
		}
		else if (req.action == "clearProperty")
		{
			if (req.propertyKey == "")
			{
				resp.status = "error";
				resp.message = "propertyKey parameter required for clearProperty";
				return resp;
			}

			string pathErr;
			array<ref ContainerIdPathEntry> pathEntries = BuildPathEntries(req.propertyPath, pathErr);
			if (pathErr != "")
			{
				resp.status = "error";
				resp.message = pathErr;
				return resp;
			}

			api.BeginEntityAction("Clear property via NetAPI");
			bool result = api.ClearVariableValue(entSrc, pathEntries, req.propertyKey);
			api.EndEntityAction();

			if (result)
			{
				resp.status = "ok";
				resp.message = "Property '" + req.propertyKey + "' cleared";
			}
			else
			{
				resp.status = "error";
				resp.message = "ClearVariableValue returned false for key: " + req.propertyKey;
			}
		}
		else if (req.action == "getProperty")
		{
			if (req.propertyKey == "")
			{
				resp.status = "error";
				resp.message = "propertyKey parameter required for getProperty";
				return resp;
			}

			IEntityComponentSource compSrc = null;
			if (req.propertyPath != "")
			{
				int compCount = entSrc.GetComponentCount();
				for (int ci = 0; ci < compCount; ci++)
				{
					IEntityComponentSource c = entSrc.GetComponent(ci);
					if (c && c.GetClassName() == req.propertyPath)
					{
						compSrc = c;
						break;
					}
				}
				if (!compSrc)
				{
					resp.status = "error";
					resp.message = "Component not found: " + req.propertyPath;
					return resp;
				}
			}

			BaseContainer getCont = entSrc;
			if (compSrc)
				getCont = compSrc;

			int getIndex = getCont.GetVarIndex(req.propertyKey);
			if (getIndex < 0)
			{
				resp.status = "error";
				resp.message = "Property not found: " + req.propertyKey;
				return resp;
			}

			resp.status = "ok";
			if (EMCP_WB_ReadProps.HasTypedRead(getCont.GetDataVarType(getIndex)))
			{
				resp.message = EMCP_WB_GetEntity.HeldValueText(getCont, getIndex, req.propertyKey);
			}
			else
			{
				string rawVal;
				getCont.Get(req.propertyKey, rawVal);
				resp.message = rawVal;
			}
		}
		else if (req.action == "listProperties")
		{
			IEntityComponentSource compSrc = null;
			if (req.propertyPath != "")
			{
				int compCount = entSrc.GetComponentCount();
				for (int ci = 0; ci < compCount; ci++)
				{
					IEntityComponentSource c = entSrc.GetComponent(ci);
					if (c && c.GetClassName() == req.propertyPath)
					{
						compSrc = c;
						break;
					}
				}
				if (!compSrc)
				{
					resp.status = "error";
					resp.message = "Component not found: " + req.propertyPath;
					return resp;
				}
			}

			BaseContainer listCont = entSrc;
			if (compSrc)
				listCont = compSrc;

			int numVars = listCont.GetNumVars();
			for (int v = 0; v < numVars; v++)
			{
				string varName = listCont.GetVarName(v);

				EMCP_WB_EntityProperty prop = new EMCP_WB_EntityProperty();
				prop.m_sName = varName;
				prop.m_sType = "";
				prop.m_sValue = EMCP_WB_GetEntity.HeldValueText(listCont, v, varName);
				resp.m_aProperties.Insert(prop);
			}

			resp.status = "ok";
			resp.message = "Listed " + resp.m_aProperties.Count().ToString() + " properties";
			if (req.propertyPath != "")
				resp.message = resp.message + " of " + req.propertyPath;
		}
		else if (req.action == "listArrayItems" || req.action == "addArrayItem" || req.action == "removeArrayItem" || req.action == "setArray")
		{
			return EMCP_WB_ArrayEdit.Run(api, entSrc, req.action, req.propertyPath, req.propertyKey, req.value, req.memberIndex);
		}
		else if (req.action == "setObjectClass")
		{
			if (req.propertyKey == "" || req.value == "")
			{
				resp.status = "error";
				resp.message = "propertyKey and value (new class name) required for setObjectClass";
				return resp;
			}

			string fullPath = req.propertyPath;
			if (fullPath != "")
				fullPath += ".";
			fullPath += req.propertyKey;

			string pathErr;
			array<ref ContainerIdPathEntry> pathEntries = BuildPathEntries(fullPath, pathErr);
			if (pathErr != "")
			{
				resp.status = "error";
				resp.message = pathErr;
				return resp;
			}

			api.BeginEntityAction("Set object class via NetAPI");
			bool result = api.ChangeObjectClass(entSrc, pathEntries, req.value);
			api.EndEntityAction();

			if (result)
			{
				resp.status = "ok";
				resp.message = "Changed class of '" + req.propertyKey + "' to '" + req.value + "'";
			}
			else
			{
				resp.status = "error";
				resp.message = "ChangeObjectClass returned false: check class name";
			}
		}
		else if (req.action == "getWorldTransform")
		{
			string coords;
			entSrc.Get("coords", coords);

			EMCP_WB_EntityProperty posProp = new EMCP_WB_EntityProperty();
			posProp.m_sName = "position";
			posProp.m_sType = "vector";
			posProp.m_sValue = coords;
			resp.m_aProperties.Insert(posProp);

			EMCP_WB_EntityProperty rotProp = new EMCP_WB_EntityProperty();
			rotProp.m_sName = "rotation";
			rotProp.m_sType = "vector";
			int anglesIndex = entSrc.GetVarIndex("angles");
			if (anglesIndex >= 0)
				rotProp.m_sValue = EMCP_WB_GetEntity.HeldValueText(entSrc, anglesIndex, "angles");
			resp.m_aProperties.Insert(rotProp);

			EMCP_WB_EntityProperty parentProp = new EMCP_WB_EntityProperty();
			parentProp.m_sName = "parent";
			parentProp.m_sType = "entity";
			parentProp.m_sValue = "(none)";
			IEntitySource parentEnt = IEntitySource.Cast(entSrc.GetParent());
			if (parentEnt)
			{
				parentProp.m_sValue = parentEnt.GetName();
				if (parentProp.m_sValue == "")
					parentProp.m_sValue = "(unnamed)";
			}
			resp.m_aProperties.Insert(parentProp);

			EMCP_WB_EntityProperty childrenProp = new EMCP_WB_EntityProperty();
			childrenProp.m_sName = "children";
			childrenProp.m_sType = "int";
			childrenProp.m_sValue = entSrc.GetNumChildren().ToString();
			resp.m_aProperties.Insert(childrenProp);

			resp.status = "ok";
			resp.message = "Transform for: " + req.name;
		}
		else if (req.action == "makeVisible")
		{
			string coords;
			entSrc.Get("coords", coords);

			resp.status = "ok";
			resp.message = "Entity '" + req.name + "' found at position " + coords + ". Use wb_entity_select or manually select in hierarchy.";
		}
		else
		{
			resp.status = "error";
			resp.message = "Unknown action: " + req.action + ". Valid: move, rotate, rename, reparent, setProperty, clearProperty, getProperty, listProperties, listArrayItems, addArrayItem, removeArrayItem, setArray, setObjectClass, getWorldTransform, makeVisible";
		}

		return resp;
	}
}
