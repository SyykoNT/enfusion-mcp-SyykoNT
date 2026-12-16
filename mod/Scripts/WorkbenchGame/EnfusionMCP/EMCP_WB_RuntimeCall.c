class EMCP_WB_RuntimeArg : JsonApiStruct
{
	string type;
	string value;

	void EMCP_WB_RuntimeArg()
	{
		RegV("type");
		RegV("value");
	}
}

class EMCP_WB_RuntimeCallRequest : JsonApiStruct
{
	string token;
	string receipt;
	string entityName;
	string componentClass;
	string method;
	string returnType;
	ref array<ref EMCP_WB_RuntimeArg> args = {};

	void EMCP_WB_RuntimeCallRequest()
	{
		RegV("token");
		RegV("receipt");
		RegV("entityName");
		RegV("componentClass");
		RegV("method");
		RegV("args");
		RegV("returnType");
	}
}

class EMCP_WB_RuntimeCallResponse : JsonApiStruct
{
	string status;
	string message;
	bool inPlayMode;
	bool called;
	string returnType;
	string returnValue;
	bool withheld;
	bool truncated;
	int returnLength;
	string receipt;

	void EMCP_WB_RuntimeCallResponse()
	{
		RegV("status");
		RegV("message");
		RegV("inPlayMode");
		RegV("called");
		RegV("returnType");
		RegV("returnValue");
		RegV("withheld");
		RegV("truncated");
		RegV("returnLength");
		RegV("receipt");
	}
}

class EMCP_WB_RuntimeCall : NetApiHandler
{
	static const string WRAPPER = "EMCP_WB_RuntimeWrapper";
	static ref map<string, ref ScriptModule> s_mWrappers = new map<string, ref ScriptModule>();
	static BaseWorld s_WrapperWorld;

	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_RuntimeCallRequest();
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_RuntimeCallRequest req = EMCP_WB_RuntimeCallRequest.Cast(request);
		EMCP_WB_RuntimeCallResponse resp = new EMCP_WB_RuntimeCallResponse();
		resp.status = "refused";
		Handle(req, resp);
		Sanitize(resp, req.token);
		return resp;
	}

	protected void Sanitize(EMCP_WB_RuntimeCallResponse resp, string token)
	{
		resp.withheld = EMCP_WB_Runtime.HoldsToken(resp.returnValue, token);
		if (resp.withheld)
		{
			resp.returnValue = "";
			resp.message = "return value withheld: it holds the token";
		}
		else
		{
			resp.returnLength = resp.returnValue.Length();
			resp.truncated = resp.returnLength > EMCP_WB_Runtime.MAX_STRING;
			resp.returnValue = EMCP_WB_Runtime.Cut(resp.returnValue);
		}
		resp.message = EMCP_WB_Runtime.Withhold(resp.message, token);
		resp.returnType = EMCP_WB_Runtime.Withhold(resp.returnType, token);
		resp.receipt = EMCP_WB_Runtime.Withhold(resp.receipt, token);
	}

	protected bool RepeatsToken(EMCP_WB_RuntimeCallRequest req)
	{
		if (EMCP_WB_Runtime.HoldsToken(req.receipt, req.token) || EMCP_WB_Runtime.HoldsToken(req.entityName, req.token))
			return true;
		if (EMCP_WB_Runtime.HoldsToken(req.componentClass, req.token) || EMCP_WB_Runtime.HoldsToken(req.method, req.token))
			return true;
		foreach (EMCP_WB_RuntimeArg arg : req.args)
		{
			if (arg && arg.type == "string" && EMCP_WB_Runtime.HoldsToken(arg.value, req.token))
				return true;
		}
		return false;
	}

	protected string ShapeError(EMCP_WB_RuntimeCallRequest req)
	{
		if (!EMCP_WB_Runtime.IsToken(req.token))
			return "token must be 32 lowercase hex characters";
		if (!EMCP_WB_Runtime.IsReceipt(req.receipt))
			return "receipt must be 1 to 64 letters, digits or hyphens";
		if (!EMCP_WB_Runtime.IsIdentifier(req.componentClass))
			return "componentClass must be an identifier of up to 64 characters";
		if (!EMCP_WB_Runtime.IsIdentifier(req.method))
			return "method must be an identifier of up to 64 characters";
		if (!EMCP_WB_Runtime.IsEntityName(req.entityName))
			return "entityName must be 1 to 256 bytes without control characters";
		if (req.args.Count() > EMCP_WB_Runtime.MAX_ARGS)
			return "at most 9 args";
		foreach (int i, EMCP_WB_RuntimeArg arg : req.args)
		{
			if (!arg || !EMCP_WB_Runtime.IsArgType(arg.type))
				return "args[" + i.ToString() + "]: type must be int, float, bool, string or vector";
			if (!EMCP_WB_Runtime.IsArgValue(arg.type, arg.value))
				return "args[" + i.ToString() + "]: value is not a valid " + arg.type;
		}
		if (!EMCP_WB_Runtime.IsReturnType(req.returnType))
			return "returnType must be void, int, float, bool, string or vector";
		return "";
	}

	protected void Handle(EMCP_WB_RuntimeCallRequest req, EMCP_WB_RuntimeCallResponse resp)
	{
		if (RepeatsToken(req))
		{
			resp.message = "request repeats the token";
			return;
		}

		if (EMCP_WB_Runtime.IsReceipt(req.receipt))
			resp.receipt = req.receipt;
		if (EMCP_WB_Runtime.IsReturnType(req.returnType))
			resp.returnType = req.returnType;

		resp.message = ShapeError(req);
		if (resp.message != "")
			return;

		bool allowed;
		if (!EMCP_WB_Runtime.CheckToken(req.token, "allow " + req.componentClass + " " + req.method, allowed))
		{
			resp.message = "token not accepted";
			return;
		}
		if (!allowed)
		{
			resp.message = "not allowlisted: " + req.componentClass + "." + req.method;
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

		typename componentType = req.componentClass.ToType();
		if (!componentType)
		{
			resp.message = "unknown component class: " + req.componentClass;
			return;
		}
		if (!componentType.IsInherited(GenericComponent))
		{
			resp.message = "not a component class: " + req.componentClass;
			return;
		}

		array<Managed> components = {};
		entity.FindComponents(GenericComponent, components);
		Managed target;
		foreach (Managed component : components)
		{
			if (component.Type().IsInherited(componentType))
			{
				target = component;
				break;
			}
		}
		if (!target)
		{
			resp.message = "component not on entity: " + req.componentClass;
			return;
		}

		Print("EMCP_RT begin " + req.receipt + " " + req.componentClass + "." + req.method);
		Invoke(req, target, resp);
		Print("EMCP_RT end " + req.receipt + " " + resp.status);
	}

	protected void Invoke(EMCP_WB_RuntimeCallRequest req, Managed target, EMCP_WB_RuntimeCallResponse resp)
	{
		ref array<int> ints = {};
		ref array<float> floats = {};
		ref array<bool> bools = {};
		ref array<string> strings = {};
		ref array<vector> vectors = {};
		string argList;
		string signature;

		foreach (EMCP_WB_RuntimeArg arg : req.args)
		{
			string item;
			if (arg.type == "int")
				item = "ints[" + ints.Insert(arg.value.ToInt()) + "]";
			else if (arg.type == "float")
				item = "floats[" + floats.Insert(arg.value.ToFloat()) + "]";
			else if (arg.type == "bool")
				item = "bools[" + bools.Insert(arg.value == "true") + "]";
			else if (arg.type == "string")
				item = "strings[" + strings.Insert(arg.value) + "]";
			else
				item = "vectors[" + vectors.Insert(arg.value.ToVector()) + "]";

			if (argList != "")
				argList += ", ";
			argList += item;
			signature += arg.type + ",";
		}

		BaseWorld world = GetGame().GetWorld();
		if (world != s_WrapperWorld)
		{
			s_mWrappers.Clear();
			s_WrapperWorld = world;
		}

		string key = req.componentClass + "|" + req.method + "|" + signature + "|" + req.returnType;
		ScriptModule wrapper = s_mWrappers.Get(key);
		if (!wrapper)
		{
			string compileError;
			ref ScriptModule compiled = EMCP_WB_Runtime.CompileWrapper(BuildWrapper(req.componentClass, req.method, argList, req.returnType), compileError);
			if (!compiled)
			{
				resp.message = "unknown method or wrong argument types: " + compileError;
				return;
			}
			s_mWrappers.Set(key, compiled);
			wrapper = compiled;
		}

		string result;
		resp.called = wrapper.Call(null, WRAPPER, false, result, target, ints, floats, bools, strings, vectors);
		if (!resp.called)
		{
			resp.message = "the call failed";
			return;
		}
		resp.returnValue = result;
		resp.status = "ok";
		resp.message = "called " + req.componentClass + "." + req.method;
	}

	protected string BuildWrapper(string componentClass, string method, string argList, string returnType)
	{
		string call = "target." + method + "(" + argList + ")";
		string body;
		if (returnType == "void")
			body = "\t" + call + ";\n\treturn \"\";\n";
		else if (returnType == "string")
			body = "\treturn " + call + ";\n";
		else if (returnType == "vector")
			body = "\tvector result = " + call + ";\n\treturn result.ToString(false);\n";
		else if (returnType == "int")
			body = "\tint result = " + call + ";\n\treturn result.ToString();\n";
		else if (returnType == "float")
			body = "\tfloat result = " + call + ";\n\treturn result.ToString();\n";
		else
			body = "\tbool result = " + call + ";\n\treturn result.ToString();\n";

		string text = "string " + WRAPPER + "(Class inst, array<int> ints, array<float> floats, array<bool> bools, array<string> strings, array<vector> vectors)\n{\n";
		text += "\t" + componentClass + " target = " + componentClass + ".Cast(inst);\n";
		text += "\tif (!target)\n\t\treturn \"\";\n";
		text += body;
		text += "}\n";
		return text;
	}
}
