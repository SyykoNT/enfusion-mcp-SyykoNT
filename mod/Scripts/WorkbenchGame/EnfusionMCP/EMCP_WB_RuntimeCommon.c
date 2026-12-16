class EMCP_WB_Runtime
{
	static const int TOKEN_LENGTH = 32;
	static const int MAX_TOKEN_LINES = 64;
	static const int MAX_IDENTIFIER = 64;
	static const int MAX_RECEIPT = 64;
	static const int MAX_ENTITY_NAME = 256;
	static const int MAX_ARGS = 9;
	static const int MAX_STRING = 1024;
	static const string TOKEN_DIR = "$profile:EnfusionMCP/runtime/";
	static const string TOKEN_SUFFIX = ".token";
	static const string WITHHELD = "[withheld]";

	static ref ScriptModule CompileWrapper(string source, out string error)
	{
		int line;
		return ScriptModule.CompileScript(GetGame().GetScriptModule(), source, error, line);
	}

	static bool IsArgType(string type)
	{
		return type == "int" || type == "float" || type == "bool" || type == "string" || type == "vector";
	}

	static bool IsReturnType(string type)
	{
		return type == "void" || IsArgType(type);
	}

	static bool IsToken(string text)
	{
		if (text.Length() != TOKEN_LENGTH)
			return false;
		for (int i = 0; i < TOKEN_LENGTH; i++)
		{
			int c = text.ToAscii(i);
			bool digit = c >= 48 && c <= 57;
			bool hex = c >= 97 && c <= 102;
			if (!digit && !hex)
				return false;
		}
		return true;
	}

	static bool IsIdentifier(string text)
	{
		int length = text.Length();
		if (length < 1 || length > MAX_IDENTIFIER)
			return false;
		for (int i = 0; i < length; i++)
		{
			int c = text.ToAscii(i);
			bool letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
			bool digit = c >= 48 && c <= 57;
			if (!letter && (i == 0 || !digit))
				return false;
		}
		return true;
	}

	static bool IsReceipt(string text)
	{
		int length = text.Length();
		if (length < 1 || length > MAX_RECEIPT)
			return false;
		for (int i = 0; i < length; i++)
		{
			int c = text.ToAscii(i);
			bool letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
			bool digit = c >= 48 && c <= 57;
			if (!letter && !digit && c != 45)
				return false;
		}
		return true;
	}

	static bool IsEntityName(string text)
	{
		int length = text.Length();
		if (length < 1 || length > MAX_ENTITY_NAME)
			return false;
		for (int i = 0; i < length; i++)
		{
			int c = text.ToAscii(i) & 255;
			if (c < 32 || c == 127)
				return false;
			if (c == 194 && i + 1 < length)
			{
				int next = text.ToAscii(i + 1) & 255;
				if (next >= 128 && next <= 159)
					return false;
			}
		}
		return true;
	}

	static bool IsDigits(string text, int maxLength)
	{
		int length = text.Length();
		if (length < 1 || length > maxLength)
			return false;
		for (int i = 0; i < length; i++)
		{
			int c = text.ToAscii(i);
			if (c < 48 || c > 57)
				return false;
		}
		return true;
	}

	static bool IsIntValue(string text)
	{
		string digits = text;
		string limit = "2147483647";
		if (text.Length() > 1 && text.StartsWith("-"))
		{
			digits = text.Substring(1, text.Length() - 1);
			limit = "2147483648";
		}
		if (!IsDigits(digits, 10))
			return false;
		return digits.Length() < 10 || digits.Compare(limit) <= 0;
	}

	static bool IsFloatValue(string text)
	{
		string number = text;
		if (text.Length() > 1 && text.StartsWith("-"))
			number = text.Substring(1, text.Length() - 1);

		int dot = number.IndexOf(".");
		if (dot < 0)
			return IsDigits(number, 9);
		if (dot == 0 || dot == number.Length() - 1)
			return false;
		return IsDigits(number.Substring(0, dot), 9) && IsDigits(number.Substring(dot + 1, number.Length() - dot - 1), 9);
	}

	static bool IsVectorValue(string text)
	{
		array<string> parts = {};
		text.Split(" ", parts, false);
		if (parts.Count() != 3 || text != parts[0] + " " + parts[1] + " " + parts[2])
			return false;
		return IsFloatValue(parts[0]) && IsFloatValue(parts[1]) && IsFloatValue(parts[2]);
	}

	static bool IsArgValue(string type, string value)
	{
		if (type == "int")
			return IsIntValue(value);
		if (type == "float")
			return IsFloatValue(value);
		if (type == "bool")
			return value == "true" || value == "false";
		if (type == "string")
			return value.Length() <= MAX_STRING;
		if (type == "vector")
			return IsVectorValue(value);
		return false;
	}

	static string Cut(string text)
	{
		if (text.Length() <= MAX_STRING)
			return text;
		int length = MAX_STRING;
		while (length > 0 && (text.ToAscii(length) & 192) == 128)
			length--;
		return text.Substring(0, length) + "...";
	}

	static bool HoldsToken(string text, string token)
	{
		return IsToken(token) && text.IndexOf(token) >= 0;
	}

	static string Withhold(string text, string token)
	{
		if (HoldsToken(text, token))
			return WITHHELD;
		return text;
	}

	static string StripEol(string line)
	{
		int length = line.Length();
		if (length > 0 && line.ToAscii(length - 1) == 10)
			length--;
		if (length > 0 && line.ToAscii(length - 1) == 13)
			length--;
		return line.Substring(0, length);
	}

	static bool FileKey(string path, bool present, string nonce, out string key)
	{
		key = "";
		int first;
		int end = path.Length();
		for (int i = 0; i < end; i++)
		{
			int ch = path.ToAscii(i);
			if (ch == 47 || ch == 92)
				first = i + 1;
		}
		if (end - first >= 4)
		{
			string suffix = path.Substring(end - 4, 4);
			suffix.ToLower();
			if (suffix == ".exe")
				end -= 4;
		}
		if (end <= first || end - first > 64)
			return false;
		for (int j = first; j < end; j++)
		{
			int c = path.ToAscii(j);
			if (!(c >= 65 && c <= 90 || c >= 97 && c <= 122 || c >= 48 && c <= 57 || c == 45 || c == 95))
				return false;
		}
		string base = path.Substring(first, end - first);
		base.ToLower();
		if (!present)
			return base == "armareforgerworkbenchsteamdiag";
		if (!IsToken(nonce))
			return false;
		key = "." + base + "." + nonce;
		return true;
	}

	static bool CheckToken(string token, string allowLine, out bool allowed)
	{
		allowed = false;
		string path, nonce, key;
		Workbench.GetExecutableFilePath(path);
		bool present = System.GetCLIParam("emcpRun", nonce);
		if (!FileKey(path, present, nonce, key))
			return false;
		FileHandle file = FileIO.OpenFile(TOKEN_DIR + token + key + TOKEN_SUFFIX, FileMode.READ);
		if (!file)
			return false;

		string line;
		bool accepted = file.ReadLine(line) >= 0 && StripEol(line) == token;
		if (accepted && allowLine != "")
		{
			for (int i = 1; i < MAX_TOKEN_LINES; i++)
			{
				if (file.ReadLine(line) < 0)
					break;
				if (StripEol(line) == allowLine)
					allowed = true;
			}
		}
		file.Close();
		return accepted;
	}

	static IEntity FindPlayEntity(string entityName, out bool inPlayMode, out string error)
	{
		inPlayMode = false;
		if (!GetGame() || !GetGame().InPlayMode() || !GetGame().GetWorld())
		{
			error = "not in Play: start Play and retry";
			return null;
		}
		inPlayMode = true;

		IEntity entity = GetGame().GetWorld().FindEntityByName(entityName);
		if (!entity)
			error = "entity not found: " + entityName;
		return entity;
	}
}
