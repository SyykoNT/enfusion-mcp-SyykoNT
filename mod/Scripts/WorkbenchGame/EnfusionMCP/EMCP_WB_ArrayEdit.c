class EMCP_WB_ArrayJson
{
	static const int STRING_VALUE = 0;
	static const int NUMBER_VALUE = 1;
	static const int BOOL_VALUE = 2;
	static const int LIST_VALUE = 3;

	int m_iKind;
	string m_sText;
	ref array<ref EMCP_WB_ArrayJson> m_aItems;

	void EMCP_WB_ArrayJson()
	{
		m_aItems = {};
	}
}

class EMCP_WB_ArrayJsonReader
{
	protected string m_sText;
	protected int m_iAt;
	string m_sError;

	static EMCP_WB_ArrayJson Parse(string text, out string err)
	{
		EMCP_WB_ArrayJsonReader reader = new EMCP_WB_ArrayJsonReader();
		reader.m_sText = text;
		EMCP_WB_ArrayJson result = reader.Value(0);
		reader.Space();
		if (reader.m_sError == "" && reader.m_iAt < text.Length())
			reader.m_sError = "there is text after the value";
		err = reader.m_sError;
		if (err != "")
			return null;
		return result;
	}

	protected string Peek()
	{
		if (m_iAt >= m_sText.Length())
			return "";
		return m_sText.Get(m_iAt);
	}

	protected void Space()
	{
		string blanks = " \t\r\n";
		while (m_iAt < m_sText.Length() && blanks.Contains(m_sText.Get(m_iAt)))
			m_iAt++;
	}

	protected EMCP_WB_ArrayJson Value(int depth)
	{
		Space();
		EMCP_WB_ArrayJson v = new EMCP_WB_ArrayJson();
		string c = Peek();
		if (c == "")
		{
			m_sError = "a value is missing";
			return v;
		}

		if (c == "\"")
		{
			v.m_iKind = EMCP_WB_ArrayJson.STRING_VALUE;
			v.m_sText = Text();
			return v;
		}

		if (c == "[")
		{
			v.m_iKind = EMCP_WB_ArrayJson.LIST_VALUE;
			if (depth > 1)
			{
				m_sError = "lists are nested too deeply";
				return v;
			}
			m_iAt++;
			Space();
			if (Peek() == "]")
			{
				m_iAt++;
				return v;
			}
			while (m_sError == "")
			{
				v.m_aItems.Insert(Value(depth + 1));
				Space();
				string next = Peek();
				m_iAt++;
				if (next == "]")
					return v;
				if (next != "," && m_sError == "")
					m_sError = "a list needs ',' or ']'";
			}
			return v;
		}

		if (m_sText.Substring(m_iAt, m_sText.Length() - m_iAt).StartsWith("true"))
		{
			v.m_iKind = EMCP_WB_ArrayJson.BOOL_VALUE;
			v.m_sText = "true";
			m_iAt += 4;
			return v;
		}

		if (m_sText.Substring(m_iAt, m_sText.Length() - m_iAt).StartsWith("false"))
		{
			v.m_iKind = EMCP_WB_ArrayJson.BOOL_VALUE;
			v.m_sText = "false";
			m_iAt += 5;
			return v;
		}

		int from = m_iAt;
		string numberChars = "-+.eE0123456789";
		while (m_iAt < m_sText.Length() && numberChars.Contains(m_sText.Get(m_iAt)))
			m_iAt++;
		v.m_iKind = EMCP_WB_ArrayJson.NUMBER_VALUE;
		if (m_iAt > from)
			v.m_sText = m_sText.Substring(from, m_iAt - from);
		if (!IsNumber(v.m_sText))
			m_sError = "expected a string, a number, true, false or a list";
		return v;
	}

	protected string Text()
	{
		m_iAt++;
		string result = "";
		int from = m_iAt;
		while (m_iAt < m_sText.Length())
		{
			string c = m_sText.Get(m_iAt);
			if (c == "\"")
			{
				result += m_sText.Substring(from, m_iAt - from);
				m_iAt++;
				return result;
			}

			if (c == "\\")
			{
				result += m_sText.Substring(from, m_iAt - from);
				m_iAt++;
				string escaped = Peek();
				if (escaped != "\"" && escaped != "\\" && escaped != "/")
				{
					m_sError = "control characters and \\u escapes are not supported in strings";
					return result;
				}
				result += escaped;
				m_iAt++;
				from = m_iAt;
				continue;
			}

			int code = m_sText.ToAscii(m_iAt);
			if (code >= 0 && code < 32)
			{
				m_sError = "control characters are not supported in strings";
				return result;
			}
			m_iAt++;
		}
		m_sError = "a string has no closing quote";
		return result;
	}

	static bool IsNumber(string s)
	{
		int n = s.Length();
		int i = 0;
		if (i < n && s.Get(i) == "-")
			i++;
		int start = i;
		while (i < n && s.IsDigitAt(i))
			i++;
		if (i == start || (i - start > 1 && s.Get(start) == "0"))
			return false;
		if (i < n && s.Get(i) == ".")
		{
			i++;
			int fraction = i;
			while (i < n && s.IsDigitAt(i))
				i++;
			if (i == fraction)
				return false;
		}
		if (i < n && (s.Get(i) == "e" || s.Get(i) == "E"))
		{
			i++;
			if (i < n && (s.Get(i) == "+" || s.Get(i) == "-"))
				i++;
			int exponent = i;
			while (i < n && s.IsDigitAt(i))
				i++;
			if (i == exponent)
				return false;
		}
		return i == n;
	}
}

class EMCP_WB_ArrayTarget
{
	string m_sComponent;
	int m_iComponent;
	ref array<ref ContainerIdPathEntry> m_aSteps;
	ref array<ref ContainerIdPathEntry> m_aPath;
	string m_sKey;
	DataVarType m_eType;

	void EMCP_WB_ArrayTarget()
	{
		m_aSteps = {};
	}
}

class EMCP_WB_ArrayEditResponse : JsonApiStruct
{
	string status;
	string message;
	string action;
	string entityName;
	string arrayType;
	int index;
	int countBefore;
	int countAfter;
	string item;
	ref array<string> items;
	bool m_bEngineCalled;
	ref array<string> m_aStored;
	ref array<string> m_aPrints;
	string file;

	void EMCP_WB_ArrayEditResponse()
	{
		items = {};
		m_aPrints = {};
		m_aStored = {};
		index = -1;
		RegV("status");
		RegV("message");
		RegV("action");
		RegV("entityName");
		RegV("arrayType");
		RegV("index");
		RegV("countBefore");
		RegV("countAfter");
		RegV("item");
		RegV("items");
		RegV("file");
	}
}

class EMCP_WB_ArrayEdit
{
	static const string NO_WORLD = "Prefab array edits need a world open in World Editor (any world) so each edit is an undo step; open one and retry. Nothing was changed.";
	static const int MAX_DEPTH = 8;
	static const int ELEMENT_UNKNOWN = 0;
	static const int ELEMENT_BOOL = 1;
	static const int ELEMENT_INT = 2;

	static EMCP_WB_ArrayEditResponse Fail(EMCP_WB_ArrayEditResponse resp, string message)
	{
		resp.status = "error";
		resp.message = message;
		return resp;
	}

	static bool IsValueArray(DataVarType type)
	{
		return type == DataVarType.STRING_ARRAY || type == DataVarType.INTEGER_ARRAY || type == DataVarType.BOOLEAN_ARRAY
			|| type == DataVarType.SCALAR_ARRAY || type == DataVarType.VECTOR3_ARRAY || type == DataVarType.RESOURCE_NAME_ARRAY;
	}

	static string TypeName(DataVarType type)
	{
		switch (type)
		{
			case DataVarType.ARRAY: return "ARRAY";
			case DataVarType.NULL: return "NULL";
			case DataVarType.SCALAR: return "SCALAR";
			case DataVarType.VECTOR2: return "VECTOR2";
			case DataVarType.VECTOR3: return "VECTOR3";
			case DataVarType.VECTOR4: return "VECTOR4";
			case DataVarType.MATRIX: return "MATRIX";
			case DataVarType.COLOR: return "COLOR";
			case DataVarType.INTEGER: return "INTEGER";
			case DataVarType.TEXTURE: return "TEXTURE";
			case DataVarType.BOOLEAN: return "BOOLEAN";
			case DataVarType.STRING: return "STRING";
			case DataVarType.POINTER: return "POINTER";
			case DataVarType.FLAGS: return "FLAGS";
			case DataVarType.OBJECT: return "OBJECT";
			case DataVarType.RESOURCE_NAME: return "RESOURCE_NAME";
			case DataVarType.SCALAR_ARRAY: return "float array";
			case DataVarType.VECTOR2_ARRAY: return "VECTOR2_ARRAY";
			case DataVarType.VECTOR3_ARRAY: return "vector array";
			case DataVarType.VECTOR4_ARRAY: return "VECTOR4_ARRAY";
			case DataVarType.MATRIX_ARRAY: return "MATRIX_ARRAY";
			case DataVarType.COLOR_ARRAY: return "COLOR_ARRAY";
			case DataVarType.INTEGER_ARRAY: return "integer array";
			case DataVarType.TEXTURE_ARRAY: return "TEXTURE_ARRAY";
			case DataVarType.BOOLEAN_ARRAY: return "boolean array";
			case DataVarType.STRING_ARRAY: return "string array";
			case DataVarType.POINTER_ARRAY: return "POINTER_ARRAY";
			case DataVarType.OBJECT_ARRAY: return "object array";
			case DataVarType.RESOURCE_NAME_ARRAY: return "resource name array";
		}
		return "unknown data type";
	}

	static bool IsName(string s)
	{
		if (s == "" || s.IsDigitAt(0))
			return false;
		string allowed = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";
		for (int i = 0; i < s.Length(); i++)
		{
			if (!allowed.Contains(s.Get(i)))
				return false;
		}
		return true;
	}

	static bool IsDigits(string s, int from)
	{
		if (from >= s.Length())
			return false;
		for (int i = from; i < s.Length(); i++)
		{
			if (!s.IsDigitAt(i))
				return false;
		}
		return true;
	}

	static bool ToNumber(string s, out float v)
	{
		v = 0;
		if (!EMCP_WB_ArrayJsonReader.IsNumber(s))
			return false;
		v = s.ToFloat();
		return true;
	}

	static bool ParsePath(string text, notnull array<ref ContainerIdPathEntry> entries, out string err)
	{
		err = "";
		if (text == "")
			return true;

		array<string> parts = {};
		text.Split(".", parts, false);
		foreach (string part : parts)
		{
			string name = part;
			int index = -1;
			int open = part.IndexOf("[");
			if (open >= 0)
			{
				name = "";
				string digits = "";
				if (part.EndsWith("]") && part.Length() - open > 2)
					digits = part.Substring(open + 1, part.Length() - open - 2);
				if (open > 0 && IsDigits(digits, 0))
				{
					index = digits.ToInt();
					if (index.ToString() == digits)
						name = part.Substring(0, open);
				}
			}
			if (!IsName(name))
			{
				err = "Bad segment '" + part + "' in propertyPath '" + text + "': use name or name[index]. Nothing was changed.";
				return false;
			}
			entries.Insert(new ContainerIdPathEntry(name, index));
		}
		return true;
	}

	static string SegmentText(ContainerIdPathEntry entry)
	{
		if (entry.Index < 0)
			return entry.PropertyName;
		return entry.PropertyName + "[" + entry.Index.ToString() + "]";
	}

	static BaseContainer Owner(IEntitySource entSrc, EMCP_WB_ArrayTarget t, out string err)
	{
		err = "";
		BaseContainer current = entSrc;
		if (t.m_sComponent != "")
		{
			if (t.m_iComponent >= entSrc.GetComponentCount())
			{
				err = "The " + t.m_sComponent + " component is not there any more.";
				return null;
			}
			current = entSrc.GetComponent(t.m_iComponent);
		}

		foreach (ContainerIdPathEntry step : t.m_aSteps)
		{
			BaseContainer next = null;
			int varIndex = current.GetVarIndex(step.PropertyName);
			if (varIndex >= 0 && step.Index < 0 && current.GetDataVarType(varIndex) == DataVarType.OBJECT)
			{
				next = current.GetObject(step.PropertyName);
			}
			else if (varIndex >= 0 && step.Index >= 0 && current.GetDataVarType(varIndex) == DataVarType.OBJECT_ARRAY)
			{
				BaseContainerList list = current.GetObjectArray(step.PropertyName);
				if (list && step.Index < list.Count())
					next = list.Get(step.Index);
			}

			if (!next)
			{
				err = "Path segment '" + SegmentText(step) + "' does not exist, is empty or is out of range.";
				return null;
			}
			current = next;
		}
		return current;
	}

	static EMCP_WB_ArrayTarget Resolve(IEntitySource entSrc, string propertyPath, string key, out string err)
	{
		array<ref ContainerIdPathEntry> entries = {};
		if (!ParsePath(propertyPath, entries, err))
			return null;
		if (!IsName(key))
		{
			err = "propertyKey '" + key + "' must be one property name; put object steps and indexes in propertyPath. Nothing was changed.";
			return null;
		}

		EMCP_WB_ArrayTarget t = new EMCP_WB_ArrayTarget();
		t.m_sKey = key;
		int from = 0;
		if (entries.Count() > 0 && entries[0].Index < 0)
		{
			int matches = 0;
			for (int c = 0; c < entSrc.GetComponentCount(); c++)
			{
				IEntityComponentSource comp = entSrc.GetComponent(c);
				if (!comp || comp.GetClassName() != entries[0].PropertyName)
					continue;
				matches++;
				t.m_iComponent = c;
			}
			if (matches > 1)
			{
				err = "There is more than one " + entries[0].PropertyName + " component, so the target is ambiguous. Nothing was changed.";
				return null;
			}
			if (matches == 1)
			{
				t.m_sComponent = entries[0].PropertyName;
				from = 1;
			}
		}

		array<ref ContainerIdPathEntry> full = {};
		if (t.m_sComponent != "")
			full.Insert(new ContainerIdPathEntry("components", t.m_iComponent));
		for (int e = from; e < entries.Count(); e++)
		{
			t.m_aSteps.Insert(entries[e]);
			full.Insert(entries[e]);
		}
		if (full.Count() > 0)
			t.m_aPath = full;

		BaseContainer owner = Owner(entSrc, t, err);
		if (!owner)
		{
			err += " Nothing was changed.";
			return null;
		}

		int keyIndex = owner.GetVarIndex(key);
		if (keyIndex < 0)
		{
			err = "No property '" + key + "' on " + owner.GetClassName() + ". Nothing was changed.";
			return null;
		}
		t.m_eType = owner.GetDataVarType(keyIndex);
		if (!IsValueArray(t.m_eType) && t.m_eType != DataVarType.OBJECT_ARRAY)
		{
			err = "Property '" + key + "' is not a supported array (" + TypeName(t.m_eType) + "); supported: string, integer, boolean, float, vector, resource name and object arrays. Nothing was changed.";
			return null;
		}
		return t;
	}

	static float Magnitude(float v)
	{
		if (v < 0)
			v = -v;
		if (v == 0)
			return 0;
		float m = 1;
		for (int up = 0; up < 40 && v >= m * 10; up++)
			m *= 10;
		for (int down = 0; down < 46 && v < m; down++)
			m /= 10;
		return m;
	}

	static bool SameFloat(float wanted, float got)
	{
		if (wanted == 0 || got == 0)
			return wanted == got;
		float diff = got - wanted;
		if (diff < 0)
			diff = -diff;
		return diff <= Magnitude(wanted) * 0.000501;
	}

	static string EngineText(float v)
	{
		float m = Magnitude(v);
		if (m == 0)
			return "0";
		if (m < 0.0001)
		{
			int exponent = 0;
			float mantissa = v;
			while (mantissa < 0.99995 && mantissa > -0.99995)
			{
				mantissa *= 10;
				exponent++;
			}
			return EngineText(mantissa) + "e-" + exponent.ToString();
		}
		int decimals = 3;
		float step = m;
		while (step >= 10)
		{
			step /= 10;
			decimals--;
		}
		while (step < 0.5 && decimals < 12)
		{
			step *= 10;
			decimals++;
		}
		if (decimals < 0)
			decimals = 0;
		string s = v.ToString(-1, decimals);
		if (s.Contains("."))
		{
			while (s.EndsWith("0"))
				s = s.Substring(0, s.Length() - 1);
			if (s.EndsWith("."))
				s = s.Substring(0, s.Length() - 1);
		}
		return s;
	}

	static bool ReadItems(BaseContainer cont, string key, DataVarType type, notnull array<string> items)
	{
		items.Clear();
		if (type == DataVarType.STRING_ARRAY)
		{
			array<string> texts = {};
			if (!cont.Get(key, texts))
				return false;
			items.Copy(texts);
			return true;
		}
		if (type == DataVarType.RESOURCE_NAME_ARRAY)
		{
			array<ResourceName> names = {};
			if (!cont.Get(key, names))
				return false;
			foreach (ResourceName resourceName : names)
				items.Insert(resourceName);
			return true;
		}
		if (type == DataVarType.INTEGER_ARRAY)
		{
			array<int> numbers = {};
			if (!cont.Get(key, numbers))
				return false;
			foreach (int number : numbers)
				items.Insert(number.ToString());
			return true;
		}
		if (type == DataVarType.BOOLEAN_ARRAY)
		{
			array<bool> flags = {};
			if (!cont.Get(key, flags))
				return false;
			foreach (bool flag : flags)
			{
				if (flag)
					items.Insert("1");
				else
					items.Insert("0");
			}
			return true;
		}
		if (type == DataVarType.SCALAR_ARRAY)
		{
			array<float> floats = {};
			if (!cont.Get(key, floats))
				return false;
			foreach (float f : floats)
				items.Insert(EMCP_WB_ReadProps.FloatText(f));
			return true;
		}
		if (type == DataVarType.VECTOR3_ARRAY)
		{
			array<vector> vectors = {};
			if (!cont.Get(key, vectors))
				return false;
			foreach (vector v : vectors)
				items.Insert(EMCP_WB_ReadProps.FloatText(v[0]) + " " + EMCP_WB_ReadProps.FloatText(v[1]) + " " + EMCP_WB_ReadProps.FloatText(v[2]));
			return true;
		}
		return false;
	}

	static bool SameItem(DataVarType type, string wanted, string got)
	{
		float x;
		float y;
		if (type == DataVarType.SCALAR_ARRAY && ToNumber(wanted, x) && ToNumber(got, y))
			return SameFloat(x, y);
		if (type == DataVarType.VECTOR3_ARRAY)
		{
			array<string> a = {};
			array<string> b = {};
			wanted.Split(" ", a, true);
			got.Split(" ", b, true);
			if (a.Count() != 3 || b.Count() != 3)
				return false;
			for (int i = 0; i < 3; i++)
			{
				if (!ToNumber(a[i], x) || !ToNumber(b[i], y) || !SameFloat(x, y))
					return false;
			}
			return true;
		}
		return wanted == got;
	}

	static bool SameItems(DataVarType type, notnull array<string> wanted, notnull array<string> got)
	{
		if (wanted.Count() != got.Count())
			return false;
		for (int i = 0; i < wanted.Count(); i++)
		{
			if (!SameItem(type, wanted[i], got[i]))
				return false;
		}
		return true;
	}

	static string ShownItem(DataVarType type, string item)
	{
		float x;
		float y;
		float z;
		if (type == DataVarType.SCALAR_ARRAY && ToNumber(item, x))
			return EngineText(x);
		if (type == DataVarType.VECTOR3_ARRAY)
		{
			array<string> parts = {};
			item.Split(" ", parts, true);
			if (parts.Count() == 3 && ToNumber(parts[0], x) && ToNumber(parts[1], y) && ToNumber(parts[2], z))
				return EngineText(x) + " " + EngineText(y) + " " + EngineText(z);
		}
		return item;
	}

	static string Shown(DataVarType type, notnull array<string> items)
	{
		string text = "";
		int count = items.Count();
		for (int i = 0; i < count && i < 50; i++)
		{
			if (i > 0)
				text += ", ";
			text += "'" + ShownItem(type, items[i]) + "'";
		}
		if (count > 50)
			text += ", ...";
		return "[" + text + "] (" + count.ToString() + " items)";
	}

	static string UnwritableItem(string item)
	{
		if (item == "")
			return "Item '' is not accepted: an empty string item cannot be written reliably. Nothing was changed.";
		if (item.Contains(","))
			return "Item '" + item + "' is not accepted: the engine text form cannot carry a comma. Nothing was changed.";
		return "";
	}

	static bool IsInteger(string s)
	{
		int from = 0;
		if (s.StartsWith("-"))
			from = 1;
		if (!IsDigits(s, from))
			return false;
		int number = s.ToInt();
		return number.ToString() == s;
	}

	static bool IsResourceRef(string s)
	{
		if (s.Length() < 19 || s.Get(0) != "{" || s.Get(17) != "}")
			return false;
		string hex = "0123456789abcdefABCDEF";
		for (int i = 1; i < 17; i++)
		{
			if (!hex.Contains(s.Get(i)))
				return false;
		}
		return true;
	}

	static int DeclaredElement(BaseContainer owner, string key)
	{
		string className = owner.GetClassName();
		typename holder = className.ToType();
		if (!holder)
			return ELEMENT_UNKNOWN;

		array<bool> flags = {};
		array<int> numbers = {};
		int count = holder.GetVariableCount();
		for (int i = 0; i < count; i++)
		{
			if (holder.GetVariableName(i) != key)
				continue;
			typename declared = holder.GetVariableType(i);
			if (declared == flags.Type())
				return ELEMENT_BOOL;
			if (declared == numbers.Type())
				return ELEMENT_INT;
			break;
		}
		return ELEMENT_UNKNOWN;
	}

	static string IntegerItemRefusal(int element, bool isBool, string text, string key)
	{
		if (element == ELEMENT_INT)
		{
			if (!isBool)
				return "";
			return "A true or false item is not accepted: '" + key + "' is declared array<int>. Nothing was changed.";
		}
		if (text == "0" || text == "1")
			return "";
		if (element == ELEMENT_BOOL)
			return "Item '" + text + "' is not accepted: '" + key + "' is declared array<bool>, which takes true, false, 0 or 1. Nothing was changed.";
		return "Item '" + text + "' is not accepted: cannot tell a bool array from an int array for " + key + ", so only true, false, 0 and 1 are written. Nothing was changed.";
	}

	static bool ItemText(DataVarType type, EMCP_WB_ArrayJson v, int element, string key, out string text, out string err)
	{
		err = "";
		text = "";
		string given = v.m_sText;
		if (v.m_iKind == EMCP_WB_ArrayJson.LIST_VALUE)
			given = "[...]";
		string form = "";
		if (type == DataVarType.STRING_ARRAY)
		{
			if (v.m_iKind == EMCP_WB_ArrayJson.STRING_VALUE)
				text = v.m_sText;
			else
				form = "a JSON string";
		}
		else if (type == DataVarType.RESOURCE_NAME_ARRAY)
		{
			if (v.m_iKind == EMCP_WB_ArrayJson.STRING_VALUE && (v.m_sText == "" || IsResourceRef(v.m_sText)))
				text = v.m_sText;
			else
				form = "a JSON string \"{GUID}path\"";
		}
		else if (type == DataVarType.INTEGER_ARRAY)
		{
			bool isBool = v.m_iKind == EMCP_WB_ArrayJson.BOOL_VALUE;
			if (isBool && v.m_sText == "true")
				text = "1";
			else if (isBool)
				text = "0";
			else if (v.m_iKind == EMCP_WB_ArrayJson.NUMBER_VALUE && IsInteger(v.m_sText))
				text = v.m_sText;
			else
				form = "a whole number (a bool array, which reports as integer: true, false, 0 or 1)";

			if (form == "")
			{
				err = IntegerItemRefusal(element, isBool, text, key);
				if (err != "")
					return false;
			}
		}
		else if (type == DataVarType.BOOLEAN_ARRAY)
		{
			if (v.m_sText == "true" && v.m_iKind == EMCP_WB_ArrayJson.BOOL_VALUE)
				text = "1";
			else if (v.m_sText == "false" && v.m_iKind == EMCP_WB_ArrayJson.BOOL_VALUE)
				text = "0";
			else if (v.m_iKind == EMCP_WB_ArrayJson.NUMBER_VALUE && (v.m_sText == "0" || v.m_sText == "1"))
				text = v.m_sText;
			else
				form = "true, false, 0 or 1";
		}
		else if (type == DataVarType.SCALAR_ARRAY)
		{
			if (v.m_iKind == EMCP_WB_ArrayJson.NUMBER_VALUE)
				text = v.m_sText;
			else
				form = "a number";
		}
		else if (type == DataVarType.VECTOR3_ARRAY)
		{
			form = "a list of three numbers, e.g. [0,1,0]";
			if (v.m_iKind == EMCP_WB_ArrayJson.LIST_VALUE && v.m_aItems.Count() == 3
				&& v.m_aItems[0].m_iKind == EMCP_WB_ArrayJson.NUMBER_VALUE
				&& v.m_aItems[1].m_iKind == EMCP_WB_ArrayJson.NUMBER_VALUE
				&& v.m_aItems[2].m_iKind == EMCP_WB_ArrayJson.NUMBER_VALUE)
			{
				form = "";
				text = v.m_aItems[0].m_sText + " " + v.m_aItems[1].m_sText + " " + v.m_aItems[2].m_sText;
			}
		}

		if (form != "")
		{
			err = "Item '" + given + "' is not accepted for this " + TypeName(type) + ": expected " + form + ". Nothing was changed.";
			return false;
		}
		err = UnwritableItem(text);
		return err == "";
	}

	static bool ListText(DataVarType type, string value, int element, string key, notnull array<string> items, out string err)
	{
		items.Clear();
		string parseError;
		EMCP_WB_ArrayJson list = EMCP_WB_ArrayJsonReader.Parse(value, parseError);
		if (!list || list.m_iKind != EMCP_WB_ArrayJson.LIST_VALUE)
		{
			err = "value must be a JSON array for this " + TypeName(type) + " " + parseError + ". Nothing was changed.";
			return false;
		}

		foreach (EMCP_WB_ArrayJson entry : list.m_aItems)
		{
			string text;
			if (!ItemText(type, entry, element, key, text, err))
				return false;
			items.Insert(text);
		}
		return true;
	}

	static string FieldText(BaseContainer cont, int varIndex, string name, DataVarType type)
	{
		if (IsValueArray(type))
		{
			array<string> items = {};
			if (ReadItems(cont, name, type, items))
			{
				string joined = "=";
				foreach (string item : items)
					joined += item.Length().ToString() + ":" + item;
				return joined;
			}
		}
		else if (EMCP_WB_ReadProps.HasTypedRead(type))
		{
			string held;
			if (EMCP_WB_ReadProps.ReadHeldValue(cont, varIndex, name, held))
				return "=" + held;
		}

		if (!cont.IsVariableSet(name))
			return "unset";
		return "";
	}

	static string Fingerprint(BaseContainer cont, int depth)
	{
		if (!cont || depth >= MAX_DEPTH)
			return "";
		string result = cont.GetClassName() + "{";

		int count = cont.GetNumVars();
		for (int v = 0; v < count; v++)
		{
			string name = cont.GetVarName(v);
			DataVarType type = cont.GetDataVarType(v);
			string text = "";
			if (type == DataVarType.OBJECT)
			{
				BaseContainer child = cont.GetObject(name);
				if (child)
					text = Fingerprint(child, depth + 1);
				else
					text = "(null)";
			}
			else if (type == DataVarType.OBJECT_ARRAY)
			{
				array<string> prints = {};
				if (!ReadMembers(cont, name, depth + 1, prints))
					return "";
				text = "[";
				foreach (string memberPrint : prints)
					text += memberPrint.Length().ToString() + ":" + memberPrint;
				text += "]";
			}
			else
			{
				text = FieldText(cont, v, name, type);
			}
			if (text == "")
				return "";
			result += name + "=" + text.Length().ToString() + ":" + text + ";";
		}
		return result + "}";
	}

	static bool ReadClasses(BaseContainer owner, string key, notnull array<string> classes)
	{
		classes.Clear();
		if (!owner)
			return false;
		int varIndex = owner.GetVarIndex(key);
		if (varIndex < 0 || owner.GetDataVarType(varIndex) != DataVarType.OBJECT_ARRAY)
			return false;

		BaseContainerList list = owner.GetObjectArray(key);
		if (!list)
			return !owner.IsVariableSet(key);
		for (int i = 0; i < list.Count(); i++)
		{
			BaseContainer member = list.Get(i);
			if (!member)
				return false;
			classes.Insert(member.GetClassName());
		}
		return true;
	}

	static bool ReadMembers(BaseContainer owner, string key, int depth, notnull array<string> prints)
	{
		prints.Clear();
		array<string> classes = {};
		if (!ReadClasses(owner, key, classes))
			return false;
		for (int i = 0; i < classes.Count(); i++)
		{
			string memberPrint = Fingerprint(owner.GetObjectArray(key).Get(i), depth);
			if (memberPrint == "")
				return false;
			prints.Insert(memberPrint);
		}
		return true;
	}

	static string VerifyMembers(BaseContainer owner, string key, notnull array<string> wanted)
	{
		array<string> classes = {};
		if (!ReadClasses(owner, key, classes))
			return "the array could not be read";
		array<string> got = {};
		if (!ReadMembers(owner, key, 0, got))
			return "not every member could be read; classes read: " + Shown(DataVarType.STRING_ARRAY, classes);
		if (!SameItems(DataVarType.STRING_ARRAY, wanted, got))
			return "the members differ; classes read: " + Shown(DataVarType.STRING_ARRAY, classes);
		return "";
	}

	static string VerifySaved(IEntitySource entSrc, string propertyPath, string key, EMCP_WB_ArrayEditResponse written)
	{
		string err;
		EMCP_WB_ArrayTarget t = Resolve(entSrc, propertyPath, key, err);
		if (!t)
			return "the array cannot be found";
		BaseContainer owner = Owner(entSrc, t, err);
		if (t.m_eType == DataVarType.OBJECT_ARRAY)
			return VerifyMembers(owner, key, written.m_aPrints);

		array<string> got = {};
		if (!owner || !ReadItems(owner, key, t.m_eType, got))
			return "the array could not be read";
		if (!SameItems(t.m_eType, written.m_aStored, got))
			return "read: " + Shown(t.m_eType, got);
		return "";
	}

	static bool HoldsMember(BaseContainer cont, notnull array<ref ContainerIdPathEntry> steps, int depth, string key, BaseContainer member)
	{
		if (!cont)
			return false;
		if (depth == steps.Count())
		{
			BaseContainerList members = cont.GetObjectArray(key);
			if (!members)
				return false;
			for (int i = 0; i < members.Count(); i++)
			{
				if (members.Get(i) == member)
					return true;
			}
			return false;
		}

		ContainerIdPathEntry step = steps[depth];
		if (step.Index < 0)
			return HoldsMember(cont.GetObject(step.PropertyName), steps, depth + 1, key, member);

		BaseContainerList list = cont.GetObjectArray(step.PropertyName);
		if (!list)
			return false;
		for (int n = 0; n < list.Count(); n++)
		{
			if (HoldsMember(list.Get(n), steps, depth + 1, key, member))
				return true;
		}
		return false;
	}

	static bool LevelHolds(BaseContainer level, EMCP_WB_ArrayTarget t, BaseContainer member)
	{
		if (t.m_sComponent == "")
			return HoldsMember(level, t.m_aSteps, 0, t.m_sKey, member);

		IEntitySource entity = IEntitySource.Cast(level);
		if (!entity)
			return false;
		for (int c = 0; c < entity.GetComponentCount(); c++)
		{
			IEntityComponentSource comp = entity.GetComponent(c);
			if (comp && comp.GetClassName() == t.m_sComponent && HoldsMember(comp, t.m_aSteps, 0, t.m_sKey, member))
				return true;
		}
		return false;
	}

	static string InheritedRefusal(IEntitySource entSrc, EMCP_WB_ArrayTarget t, BaseContainer member, int index)
	{
		bool inherited = member.GetAncestor() != null;
		BaseContainer level = entSrc.GetAncestor();
		while (level && !inherited)
		{
			inherited = LevelHolds(level, t, member);
			level = level.GetAncestor();
		}
		if (!inherited && t.m_sComponent != "")
		{
			BaseContainer templateLevel = entSrc.GetComponent(t.m_iComponent).GetAncestor();
			while (templateLevel && !inherited)
			{
				inherited = HoldsMember(templateLevel, t.m_aSteps, 0, t.m_sKey, member);
				templateLevel = templateLevel.GetAncestor();
			}
		}
		if (!inherited)
			return "";

		BaseContainer origin = member;
		while (origin.GetAncestor())
			origin = origin.GetAncestor();
		string definedBy = "";
		BaseContainer prefab = entSrc.GetAncestor();
		while (prefab)
		{
			if (LevelHolds(prefab, t, origin))
				definedBy = " " + prefab.GetResourceName();
			prefab = prefab.GetAncestor();
		}
		return "Cannot remove item " + index.ToString() + " (" + member.GetClassName() + ") of array '" + t.m_sKey + "': it comes from an ancestor prefab"
			+ definedBy + ", so the removal would not persist; edit that prefab. Nothing was changed.";
	}

	static void InsertItem(notnull array<string> list, string item, int at)
	{
		if (at >= list.Count())
			list.Insert(item);
		else
			list.InsertAt(item, at);
	}

	static string IndexRefusal(int index, string key, int count)
	{
		return "index " + index.ToString() + " is outside " + key + " (count " + count.ToString() + "); nothing was changed";
	}

	static EMCP_WB_ArrayEditResponse Run(WorldEditorAPI api, IEntitySource entSrc, string action, string propertyPath, string key, string value, int memberIndex)
	{
		EMCP_WB_ArrayEditResponse resp = new EMCP_WB_ArrayEditResponse();
		resp.action = action;
		resp.entityName = entSrc.GetName();
		if (key == "")
			return Fail(resp, "propertyKey (array name) required for " + action);

		string err;
		EMCP_WB_ArrayTarget t = Resolve(entSrc, propertyPath, key, err);
		if (!t)
			return Fail(resp, err);
		resp.arrayType = TypeName(t.m_eType);

		if (t.m_eType == DataVarType.OBJECT_ARRAY)
			return RunObjects(api, entSrc, t, resp, value, memberIndex);
		return RunValues(api, entSrc, t, resp, value, memberIndex);
	}

	static EMCP_WB_ArrayEditResponse RunValues(WorldEditorAPI api, IEntitySource entSrc, EMCP_WB_ArrayTarget t, EMCP_WB_ArrayEditResponse resp, string value, int memberIndex)
	{
		string err;
		BaseContainer owner = Owner(entSrc, t, err);
		array<string> before = {};
		if (!owner || !ReadItems(owner, t.m_sKey, t.m_eType, before))
			return Fail(resp, "Could not read array '" + t.m_sKey + "'. Nothing was changed.");
		int count = before.Count();
		resp.countBefore = count;
		resp.countAfter = count;

		if (resp.action == "listArrayItems")
		{
			foreach (string listed : before)
				resp.items.Insert(ShownItem(t.m_eType, listed));
			resp.status = "ok";
			resp.message = "Listed " + count.ToString() + " items";
			return resp;
		}

		array<string> wanted = {};
		wanted.Copy(before);
		int at = memberIndex;
		int element = ELEMENT_UNKNOWN;
		if (t.m_eType == DataVarType.INTEGER_ARRAY)
			element = DeclaredElement(owner, t.m_sKey);
		if (resp.action == "setArray")
		{
			if (!ListText(t.m_eType, value, element, t.m_sKey, wanted, err))
				return Fail(resp, err);
			at = -1;
		}
		else if (resp.action == "addArrayItem")
		{
			if (at < -1 || at > count)
				return Fail(resp, IndexRefusal(at, t.m_sKey, count));
			string parseError;
			EMCP_WB_ArrayJson parsed = EMCP_WB_ArrayJsonReader.Parse(value, parseError);
			if (!parsed)
				return Fail(resp, "value must be one JSON item for this " + resp.arrayType + ": " + parseError + ". Nothing was changed.");
			string itemText;
			if (!ItemText(t.m_eType, parsed, element, t.m_sKey, itemText, err))
				return Fail(resp, err);
			if (at == -1)
				at = count;
			InsertItem(wanted, itemText, at);
		}
		else if (resp.action == "removeArrayItem")
		{
			if (at < 0 || at >= count)
				return Fail(resp, IndexRefusal(at, t.m_sKey, count));
			resp.item = ShownItem(t.m_eType, before[at]);
			wanted.RemoveOrdered(at);
		}
		else
		{
			return Fail(resp, "Unknown array action: " + resp.action);
		}

		string joined = "";
		foreach (int i, string entry : wanted)
		{
			err = UnwritableItem(entry);
			if (err != "")
				return Fail(resp, err);
			if (i > 0)
				joined += ",";
			joined += entry;
		}

		if (!api)
			return Fail(resp, "WorldEditorAPI not available. Nothing was changed.");
		resp.m_bEngineCalled = true;
		api.BeginEntityAction("Edit array via NetAPI");
		bool written = api.SetVariableValue(entSrc, t.m_aPath, t.m_sKey, joined);
		api.EndEntityAction();

		BaseContainer ownerAfter = Owner(entSrc, t, err);
		array<string> got = {};
		if (!ownerAfter || !ReadItems(ownerAfter, t.m_sKey, t.m_eType, got))
			return Fail(resp, "The write of '" + t.m_sKey + "' could not be read back; list the array before retrying.");
		resp.countAfter = got.Count();
		resp.index = at;
		if (!written || !SameItems(t.m_eType, wanted, got))
			return Fail(resp, "The write of '" + t.m_sKey + "' did not read back as asked (SetVariableValue returned " + written.ToString() + "). Read: " + Shown(t.m_eType, got) + ". Check it, and undo in Workbench if it changed.");

		resp.m_aStored = got;
		foreach (string stored : got)
			resp.items.Insert(ShownItem(t.m_eType, stored));
		if (resp.action == "addArrayItem")
			resp.item = resp.items[at];
		resp.status = "ok";
		resp.message = "Written and read back";
		return resp;
	}

	static EMCP_WB_ArrayEditResponse RunObjects(WorldEditorAPI api, IEntitySource entSrc, EMCP_WB_ArrayTarget t, EMCP_WB_ArrayEditResponse resp, string value, int memberIndex)
	{
		string err;
		BaseContainer owner = Owner(entSrc, t, err);
		if (!owner)
			return Fail(resp, err + " Nothing was changed.");
		array<string> classes = {};
		if (!ReadClasses(owner, t.m_sKey, classes))
			return Fail(resp, "Could not read array '" + t.m_sKey + "'. Nothing was changed.");
		int count = classes.Count();
		resp.countBefore = count;
		resp.countAfter = count;

		if (resp.action == "listArrayItems")
		{
			resp.items.Copy(classes);
			resp.status = "ok";
			resp.message = "Listed " + count.ToString() + " items";
			return resp;
		}

		int at = memberIndex;
		if (resp.action == "addArrayItem")
		{
			if (at < -1 || at > count)
				return Fail(resp, IndexRefusal(at, t.m_sKey, count));
			if (!IsName(value))
				return Fail(resp, "value must be the class name of the new item for an object array. Nothing was changed.");
		}
		else if (resp.action == "removeArrayItem")
		{
			if (at < 0 || at >= count)
				return Fail(resp, IndexRefusal(at, t.m_sKey, count));
			BaseContainer member = owner.GetObjectArray(t.m_sKey).Get(at);
			if (!member)
				return Fail(resp, "Item " + at.ToString() + " of '" + t.m_sKey + "' could not be read. Nothing was changed.");
			err = InheritedRefusal(entSrc, t, member, at);
			if (err != "")
				return Fail(resp, err);

			BaseContainer ancestor = owner.GetAncestor();
			int ancestorCount = 0;
			if (ancestor && ancestor.GetObjectArray(t.m_sKey))
				ancestorCount = ancestor.GetObjectArray(t.m_sKey).Count();
			if (!owner.IsVariableSetDirectly(t.m_sKey) && count == ancestorCount)
				return Fail(resp, "Cannot remove from '" + t.m_sKey + "': all items are inherited from a parent prefab; edit that prefab. Nothing was changed.");
			resp.item = classes[at];
		}
		else
		{
			return Fail(resp, "setArray is for value arrays; '" + t.m_sKey + "' is an object array (use addArrayItem and removeArrayItem). Nothing was changed.");
		}

		array<string> before = {};
		if (!ReadMembers(owner, t.m_sKey, 0, before))
			return Fail(resp, "The contents of every member of '" + t.m_sKey + "' cannot be read (an unreadable field or list, or more than " + MAX_DEPTH.ToString() + " levels), so the edit could not be verified. Nothing was changed.");

		if (!api)
			return Fail(resp, "WorldEditorAPI not available. Nothing was changed.");
		bool written;
		resp.m_bEngineCalled = true;
		api.BeginEntityAction("Edit array via NetAPI");
		if (resp.action == "addArrayItem")
		{
			int engineIndex = at;
			if (at == count)
				engineIndex = -1;
			written = api.CreateObjectArrayVariableMember(entSrc, t.m_aPath, t.m_sKey, value, engineIndex);
		}
		else
		{
			written = api.RemoveObjectArrayVariableMember(entSrc, t.m_aPath, t.m_sKey, at);
		}
		api.EndEntityAction();

		if (at == -1)
			at = count;
		resp.index = at;

		BaseContainer ownerAfter = Owner(entSrc, t, err);
		array<string> gotClasses = {};
		if (!ReadClasses(ownerAfter, t.m_sKey, gotClasses))
			return Fail(resp, "The write of '" + t.m_sKey + "' could not be read back; list the array before retrying.");
		resp.countAfter = gotClasses.Count();

		array<string> wanted = {};
		wanted.Copy(before);
		string problem = "";
		if (resp.action == "addArrayItem")
		{
			array<string> got = {};
			if (!ReadMembers(ownerAfter, t.m_sKey, 0, got))
				problem = "not every member could be read";
			else if (got.Count() != count + 1 || gotClasses[at] != value)
				problem = "the new " + value + " is not at index " + at.ToString();
			else
				InsertItem(wanted, got[at], at);
		}
		else
		{
			wanted.RemoveOrdered(at);
		}
		if (problem == "")
			problem = VerifyMembers(ownerAfter, t.m_sKey, wanted);

		if (!written || problem != "")
			return Fail(resp, "The write of '" + t.m_sKey + "' did not read back as asked (the engine returned " + written.ToString() + "; " + problem + "). Read: " + Shown(DataVarType.STRING_ARRAY, gotClasses) + ". Check it, and undo in Workbench if it changed.");

		resp.m_aPrints.Copy(wanted);
		resp.items.Copy(gotClasses);
		if (resp.action == "addArrayItem")
			resp.item = value;
		resp.status = "ok";
		resp.message = "Written and read back";
		return resp;
	}

	static string IdentityRefusal(IEntitySource entSrc, string resource, string addonId)
	{
		string loaded = entSrc.GetResourceName();
		string wanted = resource;
		loaded.ToLower();
		wanted.ToLower();
		if (loaded != wanted)
			return "The loaded resource is " + entSrc.GetResourceName() + ", not " + resource + ". Nothing was changed.";

		array<string> addons = {};
		entSrc.GetSourceAddons(addons);
		if (addons.Count() != 1 || addons[0] != addonId)
		{
			string list = "";
			foreach (string addon : addons)
				list += addon + " ";
			return resource + " does not come from addon " + addonId + " alone (source addons: " + list + "), so the file that would be written cannot be told. Nothing was changed.";
		}
		return "";
	}

	static string PhysicalFile(ResourceName resource, string addonId)
	{
		string absolute;
		if (!Workbench.GetAbsolutePath("$" + addonId + ":" + resource.GetPath(), absolute, true))
			return "";
		return absolute;
	}

	static EMCP_WB_ArrayEditResponse RunPrefab(string action, string resource, string addonId, string componentClass, string propertyPath, string key, string value, int memberIndex, string expectedFile)
	{
		EMCP_WB_ArrayEditResponse resp = new EMCP_WB_ArrayEditResponse();
		resp.action = action;
		bool resolveOnly = action == "resolvePrefabFile";
		if (resource == "" || addonId == "" || (!resolveOnly && (componentClass == "" || key == "")))
			return Fail(resp, "resource, addonId, componentClass and propertyKey required for " + action);

		bool write = !resolveOnly && action != "listArrayItems";
		WorldEditor worldEditor = Workbench.GetModule(WorldEditor);
		WorldEditorAPI api = null;
		if (worldEditor)
			api = worldEditor.GetApi();
		if (write && !api)
			return Fail(resp, NO_WORLD);
		if (write && worldEditor.IsPrefabEditMode())
			return Fail(resp, "a prefab is open in Prefab Edit; save or close it first. Nothing was changed.");

		Resource res = Resource.Load(resource);
		if (!res || !res.IsValid())
			return Fail(resp, "Could not load resource: " + resource + ". Nothing was changed.");
		IEntitySource entSrc = res.GetResource().ToEntitySource();
		if (!entSrc)
			return Fail(resp, "Not an entity prefab: " + resource + ". Nothing was changed.");

		string err = IdentityRefusal(entSrc, resource, addonId);
		if (err != "")
			return Fail(resp, err);

		if (resolveOnly || write)
		{
			ResourceName loaded = entSrc.GetResourceName();
			string physical = PhysicalFile(loaded, addonId);
			if (physical == "")
				return Fail(resp, "Workbench cannot name the file it reads for " + resource + ". Nothing was changed.");
			if (resolveOnly)
			{
				resp.file = physical;
				resp.status = "ok";
				return resp;
			}
			if (physical.Compare(expectedFile, false) != 0)
				return Fail(resp, "Workbench reads " + resource + " from " + physical + ", not from the file that was checked. Nothing was changed.");
		}

		int matches = 0;
		BaseContainer component = null;
		for (int c = 0; c < entSrc.GetComponentCount(); c++)
		{
			IEntityComponentSource comp = entSrc.GetComponent(c);
			if (comp && comp.GetClassName() == componentClass)
			{
				matches++;
				component = comp;
			}
		}
		if (matches != 1)
			return Fail(resp, resource + " has " + matches.ToString() + " " + componentClass + " components; exactly one is needed. Nothing was changed.");

		IEntitySource ancestor = IEntitySource.Cast(entSrc.GetAncestor());
		if (write && ancestor)
		{
			for (int a = 0; a < ancestor.GetComponentCount(); a++)
			{
				BaseContainer inheritedComponent = ancestor.GetComponent(a);
				if (inheritedComponent == component)
					return Fail(resp, "The prefab does not override the " + componentClass + " component, so the value would land in the ancestor. Nothing was changed.");
			}
		}

		string path = componentClass;
		if (propertyPath != "")
			path += "." + propertyPath;
		resp = Run(api, entSrc, action, path, key, value, memberIndex);
		if (resp.m_bEngineCalled && resp.status != "ok")
			resp.message += " The prefab was not saved; the Workbench memory may have changed. Nothing was retried.";
		if (!write || resp.status != "ok")
			return resp;

		if (!api.SaveEntityTemplate(entSrc))
			return Fail(resp, "SaveEntityTemplate returned false for " + resource + "; the Workbench memory and the file may both have changed. Nothing was retried.");

		Resource saved = Resource.Load(resource);
		IEntitySource savedSrc = null;
		if (saved && saved.IsValid())
			savedSrc = saved.GetResource().ToEntitySource();
		string problem = "it cannot be loaded";
		if (savedSrc)
			problem = VerifySaved(savedSrc, path, key, resp);
		if (problem != "")
			return Fail(resp, "After SaveEntityTemplate the reloaded " + resource + " does not read as written (" + problem + "); the Workbench memory and the file may both have changed. Nothing was retried.");
		return resp;
	}
}
