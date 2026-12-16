class EMCP_WB_RuntimeInspectRequest : JsonApiStruct
{
	string token;
	string entityName;

	void EMCP_WB_RuntimeInspectRequest()
	{
		RegV("token");
		RegV("entityName");
	}
}

class EMCP_WB_RuntimeField
{
	string m_sName;
	string m_sType;
	string m_sValue;
	bool m_bWithheld;
}

class EMCP_WB_RuntimeComponentInfo
{
	string m_sClass;
	ref array<ref EMCP_WB_RuntimeField> m_aFields = {};
	int m_iSkipped;
}

class EMCP_WB_RuntimeInspectResponse : JsonApiStruct
{
	string status;
	string message;
	bool inPlayMode;
	string entityName;
	string entityClass;
	ref array<ref EMCP_WB_RuntimeComponentInfo> m_aComponents = {};

	void EMCP_WB_RuntimeInspectResponse()
	{
		RegV("status");
		RegV("message");
		RegV("inPlayMode");
		RegV("entityName");
		RegV("entityClass");
	}

	override void OnPack()
	{
		StartArray("components");
		foreach (EMCP_WB_RuntimeComponentInfo info : m_aComponents)
		{
			StartObject("");
			StoreString("class", info.m_sClass);
			StartArray("fields");
			foreach (EMCP_WB_RuntimeField field : info.m_aFields)
			{
				StartObject("");
				StoreString("name", field.m_sName);
				StoreString("type", field.m_sType);
				StoreString("value", field.m_sValue);
				if (field.m_bWithheld)
					StoreBoolean("withheld", true);
				EndObject();
			}
			EndArray();
			StoreInteger("skipped", info.m_iSkipped);
			EndObject();
		}
		EndArray();
	}
}

class EMCP_WB_RuntimeInspect : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_RuntimeInspectRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_RuntimeInspectRequest req = EMCP_WB_RuntimeInspectRequest.Cast(request);
		EMCP_WB_RuntimeInspectResponse resp = new EMCP_WB_RuntimeInspectResponse();
		resp.status = "refused";
		Handle(req, resp);
		Sanitize(resp, req.token);
		return resp;
	}

	protected void Sanitize(EMCP_WB_RuntimeInspectResponse resp, string token)
	{
		resp.message = EMCP_WB_Runtime.Withhold(resp.message, token);
		resp.entityName = EMCP_WB_Runtime.Withhold(resp.entityName, token);
		resp.entityClass = EMCP_WB_Runtime.Withhold(resp.entityClass, token);
		foreach (EMCP_WB_RuntimeComponentInfo info : resp.m_aComponents)
		{
			info.m_sClass = EMCP_WB_Runtime.Withhold(info.m_sClass, token);
			foreach (EMCP_WB_RuntimeField field : info.m_aFields)
			{
				field.m_sName = EMCP_WB_Runtime.Withhold(field.m_sName, token);
				field.m_bWithheld = EMCP_WB_Runtime.HoldsToken(field.m_sValue, token);
				if (field.m_bWithheld)
					field.m_sValue = EMCP_WB_Runtime.WITHHELD;
				else
					field.m_sValue = EMCP_WB_Runtime.Cut(field.m_sValue);
			}
		}
	}

	protected void Handle(EMCP_WB_RuntimeInspectRequest req, EMCP_WB_RuntimeInspectResponse resp)
	{
		if (!EMCP_WB_Runtime.IsToken(req.token))
		{
			resp.message = "token must be 32 lowercase hex characters";
			return;
		}
		if (EMCP_WB_Runtime.HoldsToken(req.entityName, req.token))
		{
			resp.message = "request repeats the token";
			return;
		}
		if (!EMCP_WB_Runtime.IsEntityName(req.entityName))
		{
			resp.message = "entityName must be 1 to 256 bytes without control characters";
			return;
		}
		resp.entityName = req.entityName;

		bool allowed;
		if (!EMCP_WB_Runtime.CheckToken(req.token, "", allowed))
		{
			resp.message = "token not accepted";
			return;
		}

		bool inPlayMode;
		string error;
		IEntity entity = EMCP_WB_Runtime.FindPlayEntity(req.entityName, inPlayMode, error);
		resp.inPlayMode = inPlayMode;
		if (!entity)
		{
			resp.message = error;
			return;
		}
		resp.entityClass = entity.ClassName();

		array<Managed> components = {};
		entity.FindComponents(GenericComponent, components);
		foreach (Managed component : components)
		{
			resp.m_aComponents.Insert(ReadComponent(component));
		}
		resp.status = "ok";
		resp.message = "read " + resp.m_aComponents.Count().ToString() + " components";
	}

	protected EMCP_WB_RuntimeComponentInfo ReadComponent(Managed component)
	{
		EMCP_WB_RuntimeComponentInfo info = new EMCP_WB_RuntimeComponentInfo();
		info.m_sClass = component.ClassName();

		typename componentType = component.Type();
		int count = componentType.GetVariableCount();
		for (int i = 0; i < count; i++)
		{
			typename varType = componentType.GetVariableType(i);
			string typeText;
			string value;
			bool read = false;

			if (varType == int)
			{
				typeText = "int";
				int intValue;
				read = componentType.GetVariableValue(component, i, intValue);
				value = intValue.ToString();
			}
			else if (varType == float)
			{
				typeText = "float";
				float floatValue;
				read = componentType.GetVariableValue(component, i, floatValue);
				value = floatValue.ToString();
			}
			else if (varType == bool)
			{
				typeText = "bool";
				bool boolValue;
				read = componentType.GetVariableValue(component, i, boolValue);
				value = boolValue.ToString();
			}
			else if (varType == string)
			{
				typeText = "string";
				string stringValue;
				read = componentType.GetVariableValue(component, i, stringValue);
				value = stringValue;
			}
			else if (varType == vector)
			{
				typeText = "vector";
				vector vectorValue;
				read = componentType.GetVariableValue(component, i, vectorValue);
				value = vectorValue.ToString(false);
			}

			if (!read)
			{
				info.m_iSkipped++;
				continue;
			}

			EMCP_WB_RuntimeField field = new EMCP_WB_RuntimeField();
			field.m_sName = componentType.GetVariableName(i);
			field.m_sType = typeText;
			field.m_sValue = value;
			info.m_aFields.Insert(field);
		}
		return info;
	}
}
