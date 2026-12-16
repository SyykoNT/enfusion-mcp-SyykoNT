class EMCP_WB_PrefabsRequest : JsonApiStruct
{
	string action;
	string entityName;
	string templatePath;
	string ancestor;
	string resource;
	string componentClass;
	string propertyKey;
	string value;
	string propertyPath;
	string addonId;
	int    memberIndex;
	string expectedFile;

	void EMCP_WB_PrefabsRequest()
	{
		memberIndex = -1;
		RegV("action");
		RegV("entityName");
		RegV("templatePath");
		RegV("ancestor");
		RegV("resource");
		RegV("componentClass");
		RegV("propertyKey");
		RegV("value");
		RegV("propertyPath");
		RegV("addonId");
		RegV("memberIndex");
		RegV("expectedFile");
	}
}

class EMCP_WB_PrefabsResponse : JsonApiStruct
{
	string status;
	string message;
	string action;
	string entityName;
	string ancestorPath;
	string ancestorFile;
	string oldValue;
	string newValue;

	void EMCP_WB_PrefabsResponse()
	{
		RegV("status");
		RegV("message");
		RegV("action");
		RegV("entityName");
		RegV("ancestorPath");
		RegV("ancestorFile");
		RegV("oldValue");
		RegV("newValue");
	}
}

class EMCP_WB_Prefabs : NetApiHandler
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

	static bool IsNumber(string s, bool fraction)
	{
		int n = s.Length();
		int start = 0;
		if (n > 0 && s.Get(0) == "-")
			start = 1;

		int digits = 0;
		bool dot = false;
		for (int i = start; i < n; i++)
		{
			if (s.IsDigitAt(i))
			{
				digits++;
				continue;
			}

			if (!fraction || dot || s.Get(i) != ".")
				return false;

			dot = true;
		}
		return digits > 0;
	}

	static string EnumNote(array<string> names)
	{
		if (names.Count() == 0)
			return "";

		string list = "";
		foreach (int i, string enumName : names)
		{
			if (i > 0)
				list += ", ";
			list += enumName;
		}
		return " (an enum: one of " + list + ", or its number)";
	}

	static string SetTyped(BaseContainer cont, int varIndex, string key, string value)
	{
		DataVarType varType = cont.GetDataVarType(varIndex);
		bool ok = false;
		if (varType == DataVarType.SCALAR)
		{
			if (!IsNumber(value, true))
				return "Value '" + value + "' is not a number (" + key + " is a scalar)";

			float fVal = value.ToFloat();
			ok = cont.Set(key, fVal);
		}
		else if (varType == DataVarType.INTEGER)
		{
			array<string> names = {};
			array<int> values = {};
			cont.GetEnumValues(varIndex, names, values);
			int nVal;
			int at = names.Find(value);
			if (at >= 0 && at < values.Count())
			{
				nVal = values[at];
			}
			else if (IsNumber(value, false))
			{
				nVal = value.ToInt();
				if (names.Count() > 0 && !values.Contains(nVal))
					return "Value '" + value + "' is not an integer for " + key + EnumNote(names);
			}
			else
			{
				string note = EnumNote(names);
				return "Value '" + value + "' is not an integer for " + key + note;
			}
			ok = cont.Set(key, nVal);
		}
		else if (varType == DataVarType.BOOLEAN)
		{
			bool bVal = (value == "true" || value == "1");
			if (!bVal && value != "false" && value != "0")
				return "Value '" + value + "' is not true, false, 1 or 0 (" + key + " is a boolean)";

			ok = cont.Set(key, bVal);
		}
		else if (varType == DataVarType.STRING)
		{
			ok = cont.Set(key, value);
		}
		else if (varType == DataVarType.RESOURCE_NAME)
		{
			ResourceName rnVal = value;
			ok = cont.Set(key, rnVal);
		}
		else if (varType == DataVarType.VECTOR3)
		{
			array<string> parts = {};
			value.Split(" ", parts, true);
			if (parts.Count() != 3 || !IsNumber(parts[0], true) || !IsNumber(parts[1], true) || !IsNumber(parts[2], true))
				return "Value '" + value + "' is not three numbers 'x y z' (" + key + " is a vector)";

			string xText = parts[0];
			string yText = parts[1];
			string zText = parts[2];
			float x = xText.ToFloat();
			float y = yText.ToFloat();
			float z = zText.ToFloat();
			vector vVal = Vector(x, y, z);
			ok = cont.Set(key, vVal);
		}
		else
		{
			int typeNum = varType;
			return "Property " + key + " has a type setValue does not set (DataVarType " + typeNum.ToString() + "); supported: scalar, integer or enum, boolean, string, resource name, vector3. Nothing was set.";
		}

		if (!ok)
			return "BaseContainer.Set returned false for " + key;

		return "";
	}

	static void SetValue(EMCP_WB_PrefabsRequest req, EMCP_WB_PrefabsResponse resp)
	{
		resp.status = "error";
		if (req.resource == "" || req.propertyKey == "")
		{
			resp.message = "resource and propertyKey required for setValue";
			return;
		}

		Resource res = BaseContainerTools.LoadContainer(req.resource);
		if (!res || !res.IsValid())
		{
			resp.message = "Could not load resource: " + req.resource;
			return;
		}

		BaseContainer root = res.GetResource().ToBaseContainer();
		if (!root)
		{
			resp.message = "Resource has no BaseContainer: " + req.resource;
			return;
		}

		BaseContainer target = root;
		IEntitySource ent = null;
		IEntitySource anc = null;
		if (req.componentClass != "")
		{
			ent = IEntitySource.Cast(root);
			if (!ent)
			{
				resp.message = "Not an entity prefab: " + req.resource;
				return;
			}

			target = EMCP_WB_ReadProps.FindComponent(ent, req.componentClass);
			if (!target)
			{
				resp.message = "No " + req.componentClass + " component on " + req.resource;
				return;
			}

			anc = IEntitySource.Cast(ent.GetAncestor());
			if (anc)
			{
				int ancCount = anc.GetComponentCount();
				for (int i = 0; i < ancCount; i++)
				{
					BaseContainer ancComp = anc.GetComponent(i);
					if (ancComp == target)
					{
						resp.message = "The prefab does not override the " + req.componentClass + " component, so the value would land in the ancestor. The prefab must override the component first. Nothing was set.";
						return;
					}
				}
			}
		}

		int varIndex = target.GetVarIndex(req.propertyKey);
		if (varIndex < 0)
		{
			string className = target.GetClassName();
			resp.message = "No property " + req.propertyKey + " on " + className;
			return;
		}

		string oldValue;
		if (!EMCP_WB_ReadProps.ReadHeldValue(target, varIndex, req.propertyKey, oldValue))
			oldValue = "(unread)";

		string refusal = SetTyped(target, varIndex, req.propertyKey, req.value);
		if (refusal != "")
		{
			resp.message = refusal;
			return;
		}

		resp.oldValue = oldValue;
		if (!BaseContainerTools.SaveContainer(root, req.resource))
		{
			resp.message = "SaveContainer returned false for " + req.resource + "; the new value may stay in Workbench memory until the resource is reloaded";
			return;
		}

		anc = null;
		ent = null;
		target = null;
		root = null;
		res = null;

		Resource res2 = BaseContainerTools.LoadContainer(req.resource);
		BaseContainer target2 = null;
		if (res2 && res2.IsValid())
			target2 = res2.GetResource().ToBaseContainer();

		if (target2 && req.componentClass != "")
		{
			IEntitySource ent2 = IEntitySource.Cast(target2);
			target2 = null;
			if (ent2)
				target2 = EMCP_WB_ReadProps.FindComponent(ent2, req.componentClass);
		}

		resp.newValue = "(could not read back after reload)";
		if (target2)
		{
			int varIndex2 = target2.GetVarIndex(req.propertyKey);
			string readBack;
			if (varIndex2 >= 0 && EMCP_WB_ReadProps.ReadHeldValue(target2, varIndex2, req.propertyKey, readBack))
				resp.newValue = readBack;
		}

		resp.status = "ok";
		resp.message = "Saved " + req.resource;
	}

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_PrefabsRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_PrefabsRequest req = EMCP_WB_PrefabsRequest.Cast(request);
		EMCP_WB_PrefabsResponse resp = new EMCP_WB_PrefabsResponse();
		resp.action = req.action;
		resp.entityName = req.entityName;

		if (req.action == "listArrayItems" || req.action == "addArrayItem" || req.action == "removeArrayItem" || req.action == "setArray" || req.action == "resolvePrefabFile")
			return EMCP_WB_ArrayEdit.RunPrefab(req.action, req.resource, req.addonId, req.componentClass, req.propertyPath, req.propertyKey, req.value, req.memberIndex, req.expectedFile);

		if (req.action == "setValue")
		{
			SetValue(req, resp);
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

		if (req.action == "createTemplate")
		{
			if (req.entityName == "" || req.templatePath == "")
			{
				resp.status = "error";
				resp.message = "entityName and templatePath required for createTemplate";
				return resp;
			}

			IEntitySource entSrc = FindEntityByName(api, req.entityName);
			if (!entSrc)
			{
				resp.status = "error";
				resp.message = "Entity not found: " + req.entityName;
				return resp;
			}

			api.BeginEntityAction("Create template via NetAPI");
			bool result = api.CreateEntityTemplate(entSrc, req.templatePath);
			api.EndEntityAction();

			if (result)
			{
				resp.status = "ok";
				resp.message = "Template created at: " + req.templatePath;
			}
			else
			{
				resp.status = "error";
				resp.message = "CreateEntityTemplate returned false for path: " + req.templatePath;
			}
		}
		else if (req.action == "createChild")
		{
			if (req.ancestor == "" || req.templatePath == "")
			{
				resp.status = "error";
				resp.message = "ancestor and templatePath required for createChild";
				return resp;
			}

			api.BeginEntityAction("Create child prefab via NetAPI");
			IEntitySource tempSrc = api.CreateEntity(req.ancestor, "", api.GetCurrentEntityLayerId(), null, vector.Zero, vector.Zero);
			bool created = false;
			bool deleted = false;
			if (tempSrc)
			{
				api.ClearVariableValue(tempSrc, null, "coords");
				created = api.CreateEntityTemplate(tempSrc, req.templatePath);
				deleted = api.DeleteEntity(tempSrc);
			}
			api.EndEntityAction();

			resp.status = "error";
			if (!tempSrc)
				resp.message = "Could not create a temporary entity from " + req.ancestor + " (not an entity prefab, or the current layer is locked)";
			else if (!deleted)
				resp.message = "The temporary entity from " + req.ancestor + " could not be deleted; check the current layer for an unnamed entity at 0 0 0";
			else if (!created)
				resp.message = "CreateEntityTemplate returned false for path: " + req.templatePath;
			else
			{
				resp.status = "ok";
				resp.message = "Child prefab created at: " + req.templatePath;
			}
		}
		else if (req.action == "save")
		{
			if (req.entityName == "")
			{
				resp.status = "error";
				resp.message = "entityName required for save action";
				return resp;
			}

			IEntitySource entSrc = FindEntityByName(api, req.entityName);
			if (!entSrc)
			{
				resp.status = "error";
				resp.message = "Entity not found: " + req.entityName;
				return resp;
			}

			if (req.ancestor != "")
			{
				BaseContainer current = entSrc.GetAncestor();
				if (!current || current.GetResourceName() != req.ancestor)
				{
					resp.status = "error";
					resp.message = "The prefab of " + req.entityName + " changed after it was checked. Nothing was saved.";
					return resp;
				}
			}

			bool result = api.SaveEntityTemplate(entSrc);
			if (result)
			{
				resp.status = "ok";
				resp.message = "Entity template saved for: " + req.entityName;
			}
			else
			{
				resp.status = "error";
				resp.message = "SaveEntityTemplate returned false (entity may not be a template instance)";
			}
		}
		else if (req.action == "getAncestor")
		{
			if (req.entityName == "")
			{
				resp.status = "error";
				resp.message = "entityName required for getAncestor action";
				return resp;
			}

			IEntitySource entSrc = FindEntityByName(api, req.entityName);
			if (!entSrc)
			{
				resp.status = "error";
				resp.message = "Entity not found: " + req.entityName;
				return resp;
			}

			BaseContainer ancestor = entSrc.GetAncestor();
			if (ancestor)
			{
				resp.ancestorPath = ancestor.GetResourceName();
				string absolute;
				if (Workbench.GetAbsolutePath(resp.ancestorPath, absolute, true))
					resp.ancestorFile = absolute;
				resp.status = "ok";
				resp.message = "Ancestor prefab: " + resp.ancestorPath;
			}
			else
			{
				resp.ancestorPath = "";
				resp.status = "ok";
				resp.message = "Entity has no ancestor (not a prefab instance)";
			}
		}
		else
		{
			resp.status = "error";
			resp.message = "Unknown action: " + req.action + ". Valid: createTemplate, createChild, setValue, listArrayItems, addArrayItem, removeArrayItem, setArray, save, getAncestor";
		}

		return resp;
	}
}
