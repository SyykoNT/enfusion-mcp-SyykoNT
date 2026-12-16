[BaseContainerProps()]
class AR1_CheckItem
{
	[Attribute()]
	string m_sTag;

	[Attribute()]
	ref array<ref AR1_CheckItem> m_aSub;
}

[BaseContainerProps()]
class AR1_CheckHolder
{
	[Attribute()]
	ref array<ref AR1_CheckItem> m_aO;

	[Attribute()]
	ref array<bool> m_aB;

	[Attribute()]
	ref array<int> m_aI;

	[Attribute()]
	float m_fScalar;

	[Attribute()]
	int m_iCount;
}

[WorkbenchPluginAttribute(name: "AR1 array edit check", wbModules: {"ResourceManager"})]
class AR1_ArrayEditCheck : WorkbenchPlugin
{
	protected int m_iFailed;

	protected void Check(string name, bool ok)
	{
		string result = "PASS";
		if (!ok)
		{
			result = "FAIL";
			m_iFailed++;
		}
		Print("AR1CHECK " + result + " " + name);
	}

	protected string Item(DataVarType type, string json)
	{
		string err;
		EMCP_WB_ArrayJson parsed = EMCP_WB_ArrayJsonReader.Parse(json, err);
		if (!parsed)
			return "REFUSED: " + err;
		string text;
		if (!EMCP_WB_ArrayEdit.ItemText(type, parsed, EMCP_WB_ArrayEdit.ELEMENT_UNKNOWN, "m_a", text, err))
			return "REFUSED: " + err;
		return text;
	}

	protected string FloatShown(float v)
	{
		return EMCP_WB_ArrayEdit.EngineText(v);
	}

	protected void Snapshots(BaseContainer c1, BaseContainer c2)
	{
		Resource res = BaseContainerTools.CreateContainer("AR1_CheckHolder");
		BaseContainer holder = res.GetResource().ToBaseContainer();
		array<string> none = {};
		Check("snapshot unset array is a verified empty one", EMCP_WB_ArrayEdit.VerifyMembers(holder, "m_aO", none) == "");
		Check("snapshot failed read is not empty", EMCP_WB_ArrayEdit.VerifyMembers(holder, "m_aNone", none) != "");
		Check("snapshot no owner is not empty", EMCP_WB_ArrayEdit.VerifyMembers(null, "m_aO", none) != "");

		BaseContainerList list = holder.SetObjectArray("m_aO");
		list.Insert(c1);
		list.Insert(c2);
		array<string> prints = {};
		Check("snapshot reads two members", EMCP_WB_ArrayEdit.ReadMembers(holder, "m_aO", 0, prints) && prints.Count() == 2);
		Check("snapshot same members", EMCP_WB_ArrayEdit.VerifyMembers(holder, "m_aO", prints) == "");
		if (prints.Count() == 2)
		{
			array<string> swapped = {prints[1], prints[0]};
			Check("snapshot swapped order refused", EMCP_WB_ArrayEdit.VerifyMembers(holder, "m_aO", swapped) != "");
		}
		while (list.Count() > 0 && list.Remove(list.Get(0)))
		{
		}
		Check("snapshot emptied array is a verified empty one", EMCP_WB_ArrayEdit.VerifyMembers(holder, "m_aO", none) == "");

		array<ref Resource> chain = {};
		chain.Insert(BaseContainerTools.CreateContainer("AR1_CheckItem"));
		BaseContainer top = chain[0].GetResource().ToBaseContainer();
		BaseContainer last = top;
		for (int d = 0; d < EMCP_WB_ArrayEdit.MAX_DEPTH; d++)
		{
			Resource next = BaseContainerTools.CreateContainer("AR1_CheckItem");
			chain.Insert(next);
			BaseContainer child = next.GetResource().ToBaseContainer();
			BaseContainerList sub = last.SetObjectArray("m_aSub");
			sub.Insert(child);
			last = child;
		}
		Check("snapshot too deep is unreadable", EMCP_WB_ArrayEdit.Fingerprint(top, 0) == "");
		Check("snapshot last level alone reads", EMCP_WB_ArrayEdit.Fingerprint(last, 0) != "");
	}

	protected void Elements()
	{
		Resource res = BaseContainerTools.CreateContainer("AR1_CheckHolder");
		BaseContainer holder = res.GetResource().ToBaseContainer();
		DataVarType boolType = holder.GetDataVarType(holder.GetVarIndex("m_aB"));
		Print("AR1CHECK INFO array<bool> reports " + typename.EnumToString(DataVarType, boolType));
		holder.Set("m_fScalar", 3.14151);
		string original = EMCP_WB_ArrayEdit.Fingerprint(holder, 0);
		holder.Set("m_fScalar", 3.14249);
		Check("member snapshot keeps unrounded fields", original != "" && original != EMCP_WB_ArrayEdit.Fingerprint(holder, 0));
		int integerVar = holder.GetVarIndex("m_iCount");
		array<string> badIntegers = {"", "abc"};
		foreach (string bad : badIntegers)
		{
			Check("entity integer refuses '" + bad + "'", EMCP_WB_ModifyEntity.IntegerRefusal(holder, integerVar, "m_iCount", bad).Contains("'" + bad + "'"));
			Check("prefab integer refuses '" + bad + "'", EMCP_WB_Prefabs.SetTyped(holder, integerVar, "m_iCount", bad).Contains("'" + bad + "'"));
		}
		int declaredBool = EMCP_WB_ArrayEdit.DeclaredElement(holder, "m_aB");
		int declaredInt = EMCP_WB_ArrayEdit.DeclaredElement(holder, "m_aI");
		Check("element bool proven", declaredBool == EMCP_WB_ArrayEdit.ELEMENT_BOOL);
		Check("element int proven", declaredInt == EMCP_WB_ArrayEdit.ELEMENT_INT);
		Check("element unknown key", EMCP_WB_ArrayEdit.DeclaredElement(holder, "m_aNone") == EMCP_WB_ArrayEdit.ELEMENT_UNKNOWN);

		array<string> items = {};
		string err;
		Check("bool property refuses 2", !EMCP_WB_ArrayEdit.ListText(DataVarType.INTEGER_ARRAY, "[2]", declaredBool, "m_aB", items, err) && err.Contains("array<bool>"));
		Check("bool property takes true and 0", EMCP_WB_ArrayEdit.ListText(DataVarType.INTEGER_ARRAY, "[true,0]", declaredBool, "m_aB", items, err));
		Check("int property accepts 2", EMCP_WB_ArrayEdit.ListText(DataVarType.INTEGER_ARRAY, "[2,-7]", declaredInt, "m_aI", items, err) && items.Count() == 2 && items[0] == "2");
		Check("unknown element refuses 2", !EMCP_WB_ArrayEdit.ListText(DataVarType.INTEGER_ARRAY, "[2]", EMCP_WB_ArrayEdit.ELEMENT_UNKNOWN, "m_a", items, err) && err.Contains("cannot tell a bool array from an int array for m_a"));
		Check("scalar type named", EMCP_WB_ArrayEdit.TypeName(holder.GetDataVarType(holder.GetVarIndex("m_fScalar"))) == "SCALAR");
	}

	protected void Physical()
	{
		ResourceName name = "{0000000000000000}Scripts/WorkbenchGame/AR1_ArrayEditCheck.c";
		Check("resource path without GUID", name.GetPath() == "Scripts/WorkbenchGame/AR1_ArrayEditCheck.c");

		array<string> guids = {};
		GameProject.GetLoadedAddons(guids);
		string found = "";
		foreach (string guid : guids)
		{
			string physical = EMCP_WB_ArrayEdit.PhysicalFile(name, GameProject.GetAddonID(guid));
			if (physical != "")
				found = physical;
		}
		Print("AR1CHECK INFO physical file " + found);
		Check("physical file resolved", found.EndsWith("AR1_ArrayEditCheck.c"));
		Check("physical file of a missing resource is empty", EMCP_WB_ArrayEdit.PhysicalFile("{0000000000000000}no/such/file.et", "ArmaReforger") == "");
	}

	override void RunCommandline()
	{
		m_iFailed = 0;
		EMCP_WB_ArrayEditResponse empty = new EMCP_WB_ArrayEditResponse();
		empty.status = "ok";
		empty.action = "removeArrayItem";
		empty.arrayType = "string array";
		empty.index = 0;
		empty.countBefore = 1;
		empty.item = "a";
		empty.Pack();
		string packed = empty.AsString();
		packed.Replace("\r", "");
		packed.Replace("\n", "");
		Print("AR1CHECK PACK0 " + packed);
		Check("packed empty read-back", packed.Contains("\"countAfter\":0"));
		EMCP_WB_ArrayEditResponse two = new EMCP_WB_ArrayEditResponse();
		two.status = "ok";
		two.action = "listArrayItems";
		two.arrayType = "string array";
		two.countBefore = 2;
		two.countAfter = 2;
		two.items.Insert("a");
		two.items.Insert("b");
		two.Pack();
		packed = two.AsString();
		packed.Replace("\r", "");
		packed.Replace("\n", "");
		Print("AR1CHECK PACK2 " + packed);
		Check("packed two items", packed.Contains("\"items\":[\"a\",\"b\"]"));

		Check("float text pi", FloatShown(3.14159265) == "3.142");
		Check("float text half", FloatShown(0.5) == "0.5");
		Check("float text negative", FloatShown(-2.0) == "-2");
		Check("float text zero", FloatShown(0.0) == "0");
		Check("float text large", FloatShown(12345.678) == "12346");
		Check("float same rounded", EMCP_WB_ArrayEdit.SameFloat(3.14159265, 3.142));
		Check("float not same 3 digits", !EMCP_WB_ArrayEdit.SameFloat(3.14159265, 3.14));
		Check("float not same next step", !EMCP_WB_ArrayEdit.SameFloat(3.142, 3.143));
		Check("float same zero", EMCP_WB_ArrayEdit.SameFloat(0, 0));
		Check("float not same zero", !EMCP_WB_ArrayEdit.SameFloat(0, 0.001));
		Check("float zero only zero 1e-7", !EMCP_WB_ArrayEdit.SameFloat(0, 0.0000001));
		Check("float zero only zero 5e-7", !EMCP_WB_ArrayEdit.SameFloat(0, 0.0000005));
		Check("float zero only zero read", !EMCP_WB_ArrayEdit.SameFloat(0.0000005, 0));
		float tiny = 0.0000000000001;
		string tinyShown = FloatShown(tiny);
		Check("float text tiny keeps its exponent " + tinyShown, tinyShown == "1e-13");
		Check("float not same tiny", !EMCP_WB_ArrayEdit.SameFloat(tiny, 0.0000000000002));
		Check("float not same tiny and zero", !EMCP_WB_ArrayEdit.SameFloat(0, tiny));

		array<string> ab = {"a", "b"};
		array<string> ba = {"b", "a"};
		array<string> a = {"a"};
		Check("items equal", EMCP_WB_ArrayEdit.SameItems(DataVarType.STRING_ARRAY, ab, ab));
		Check("items order", !EMCP_WB_ArrayEdit.SameItems(DataVarType.STRING_ARRAY, ab, ba));
		Check("items count", !EMCP_WB_ArrayEdit.SameItems(DataVarType.STRING_ARRAY, ab, a));
		array<string> long1 = {};
		for (int i = 0; i < 60; i++)
			long1.Insert(i.ToString());
		array<string> long2 = {};
		long2.Copy(long1);
		long2[55] = "x";
		Check("items past 50", !EMCP_WB_ArrayEdit.SameItems(DataVarType.STRING_ARRAY, long1, long2));
		array<string> f1 = {"1", "3.14159265"};
		array<string> f2 = {"1", "3.142"};
		Check("items floats rounded", EMCP_WB_ArrayEdit.SameItems(DataVarType.SCALAR_ARRAY, f1, f2));
		array<string> beforeSave = {"3.14151"};
		array<string> afterSave = {"3.14249"};
		Check("different stored floats with equal display", !EMCP_WB_ArrayEdit.SameItems(DataVarType.SCALAR_ARRAY, beforeSave, afterSave));
		beforeSave[0] = "3.14159";
		afterSave[0] = "3.142";
		Check("stored float within engine precision", EMCP_WB_ArrayEdit.SameItems(DataVarType.SCALAR_ARRAY, beforeSave, afterSave));
		array<string> v1 = {"0 1 3.14159265"};
		array<string> v2 = {"0 1 3.142"};
		array<string> v3 = {"1 0 3.142"};
		Check("items vector rounded", EMCP_WB_ArrayEdit.SameItems(DataVarType.VECTOR3_ARRAY, v1, v2));
		Check("items vector order", !EMCP_WB_ArrayEdit.SameItems(DataVarType.VECTOR3_ARRAY, v1, v3));

		Resource first = BaseContainerTools.CreateContainer("AR1_CheckItem");
		Resource second = BaseContainerTools.CreateContainer("AR1_CheckItem");
		BaseContainer c1 = first.GetResource().ToBaseContainer();
		BaseContainer c2 = second.GetResource().ToBaseContainer();
		c1.Set("m_sTag", "one");
		c2.Set("m_sTag", "one");
		Check("fingerprint equal contents", EMCP_WB_ArrayEdit.Fingerprint(c1, 0) == EMCP_WB_ArrayEdit.Fingerprint(c2, 0));
		c2.Set("m_sTag", "two");
		Check("fingerprint other tag", EMCP_WB_ArrayEdit.Fingerprint(c1, 0) != EMCP_WB_ArrayEdit.Fingerprint(c2, 0));
		Snapshots(c1, c2);
		Elements();

		Check("type name scalar", EMCP_WB_ArrayEdit.TypeName(DataVarType.SCALAR) == "SCALAR");
		Check("type name unsupported array", EMCP_WB_ArrayEdit.TypeName(DataVarType.VECTOR2_ARRAY) == "VECTOR2_ARRAY");
		Physical();

		Check("bool true is 1", Item(DataVarType.INTEGER_ARRAY, "true") == "1");
		Check("bool false is 0", Item(DataVarType.BOOLEAN_ARRAY, "false") == "0");
		Check("bool yes refused", Item(DataVarType.BOOLEAN_ARRAY, "\"yes\"").StartsWith("REFUSED"));
		Check("bool 2 refused", Item(DataVarType.BOOLEAN_ARRAY, "2").StartsWith("REFUSED"));
		Check("int text refused", Item(DataVarType.INTEGER_ARRAY, "\"1\"").StartsWith("REFUSED"));
		Check("int fraction refused", Item(DataVarType.INTEGER_ARRAY, "1.5").StartsWith("REFUSED"));
		Check("string comma refused", Item(DataVarType.STRING_ARRAY, "\"a,b\"").Contains("cannot carry a comma"));
		Check("string empty refused", Item(DataVarType.STRING_ARRAY, "\"\"").Contains("empty string item"));
		Check("string quote kept", Item(DataVarType.STRING_ARRAY, "\"a\\\"b\"") == "a\"b");
		Check("string number refused", Item(DataVarType.STRING_ARRAY, "3").StartsWith("REFUSED"));
		Check("vector", Item(DataVarType.VECTOR3_ARRAY, "[0, 1.5, -2]") == "0 1.5 -2");
		Check("vector two numbers refused", Item(DataVarType.VECTOR3_ARRAY, "[0,1]").StartsWith("REFUSED"));
		Check("resource", Item(DataVarType.RESOURCE_NAME_ARRAY, "\"{0123456789ABCDEF}a.et\"") == "{0123456789ABCDEF}a.et");
		Check("resource no guid refused", Item(DataVarType.RESOURCE_NAME_ARRAY, "\"a.et\"").StartsWith("REFUSED"));
		Check("malformed refused", Item(DataVarType.SCALAR_ARRAY, "1.").StartsWith("REFUSED"));
		Check("trailing text refused", Item(DataVarType.SCALAR_ARRAY, "1 2").StartsWith("REFUSED"));

		array<string> items = {};
		string err;
		Check("list bools", EMCP_WB_ArrayEdit.ListText(DataVarType.INTEGER_ARRAY, "[true,false]", 0, "m_a", items, err) && items.Count() == 2 && items[0] == "1" && items[1] == "0");
		Check("list empty", EMCP_WB_ArrayEdit.ListText(DataVarType.STRING_ARRAY, "[]", 0, "m_a", items, err) && items.Count() == 0);
		Check("list mixed bool refused", !EMCP_WB_ArrayEdit.ListText(DataVarType.INTEGER_ARRAY, "[true,5]", 0, "m_a", items, err));
		Check("list comma refused", !EMCP_WB_ArrayEdit.ListText(DataVarType.STRING_ARRAY, "[\"a\",\"b,c\"]", 0, "m_a", items, err));
		Check("list not a list refused", !EMCP_WB_ArrayEdit.ListText(DataVarType.STRING_ARRAY, "\"a\"", 0, "m_a", items, err));
		Check("list trailing comma refused", !EMCP_WB_ArrayEdit.ListText(DataVarType.INTEGER_ARRAY, "[1,]", 0, "m_a", items, err));

		array<ref ContainerIdPathEntry> entries = {};
		Check("path nested", EMCP_WB_ArrayEdit.ParsePath("Comp.m_aO[1]", entries, err) && entries.Count() == 2 && entries[1].Index == 1);
		entries.Clear();
		Check("path letters refused", !EMCP_WB_ArrayEdit.ParsePath("Comp.m_aO[x]", entries, err) && err.Contains("m_aO[x]"));
		entries.Clear();
		Check("path suffix refused", !EMCP_WB_ArrayEdit.ParsePath("Comp.m_aO[1]x", entries, err));
		entries.Clear();
		Check("path empty part refused", !EMCP_WB_ArrayEdit.ParsePath("Comp..m_aO", entries, err));
		array<string> badPaths = {"m_aO[", "m_aO[]", "m_aO[1]x", "[1]", "m_aO[-1]", "m_aO[01]"};
		foreach (string badPath : badPaths)
		{
			entries.Clear();
			Check("path refused " + badPath, !EMCP_WB_ArrayEdit.ParsePath(badPath, entries, err) && err.Contains(badPath));
		}

		array<string> badIndexes = {"a[]", "a[x]", "a[-1]", "a[01]", "a[99999999999]", "a[1]x", "a[", "[1]", "a..b", "a[0].b[]"};
		foreach (string badIndex : badIndexes)
		{
			string pathErr;
			array<ref ContainerIdPathEntry> built = EMCP_WB_ModifyEntity.BuildPathEntries(badIndex, pathErr);
			Check("build path refused " + badIndex, !built && pathErr.Contains(badIndex));
			string segName;
			int segIndex;
			Check("read segment refused " + badIndex, !EMCP_WB_ReadProps.ParseSegment(badIndex, segName, segIndex));
		}
		string goodErr;
		array<ref ContainerIdPathEntry> goodPath = EMCP_WB_ModifyEntity.BuildPathEntries("Comp.m_aO[1].m_aNames", goodErr);
		Check("build path nested", goodErr == "" && goodPath && goodPath.Count() == 3 && goodPath[1].Index == 1);
		string readName;
		int readIndex;
		Check("read segment indexed", EMCP_WB_ReadProps.ParseSegment("a[12]", readName, readIndex) && readName == "a" && readIndex == 12);
		Check("read segment plain", EMCP_WB_ReadProps.ParseSegment("a", readName, readIndex) && readName == "a" && readIndex == -1);
		array<float> samples = {0, 2, -0.5, 3.14159265, 12345678, 0.0000001};
		foreach (float sample : samples)
		{
			string readText = EMCP_WB_ReadProps.FloatText(sample);
			float back;
			Check("float read text is a number " + readText, EMCP_WB_ArrayEdit.ToNumber(readText, back));
		}

		Print("AR1CHECK END failed=" + m_iFailed.ToString());
	}
}
