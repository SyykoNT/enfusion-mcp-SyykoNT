[WorkbenchPluginAttribute(name: "Runtime key probe", wbModules: {"ResourceManager"})]
class RuntimeKeyProbe : WorkbenchPlugin
{
	void Row(string path, bool present, string nonce, string expected)
	{
		string key;
		if (!EMCP_WB_Runtime.FileKey(path, present, nonce, key))
			key = "refuse";
		PrintFormat("RuntimeKeyProbe path=[%1] expected=[%2] actual=[%3]", path, expected, key);
	}

	override void RunCommandline()
	{
		Row("c:\\work/LANE-W_2.EXE", true, "0123456789abcdef0123456789abcdef", ".lane-w_2.0123456789abcdef0123456789abcdef");
		Row("lane.", true, "0123456789abcdef0123456789abcdef", "refuse");
		Row("a b", true, "0123456789abcdef0123456789abcdef", "refuse");
		Row("é", true, "0123456789abcdef0123456789abcdef", "refuse");
		Row("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", true, "0123456789abcdef0123456789abcdef", ".aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.0123456789abcdef0123456789abcdef");
		Row("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", true, "0123456789abcdef0123456789abcdef", "refuse");
		Row("", true, "0123456789abcdef0123456789abcdef", "refuse");
		Row("lane.exe", true, "1", "refuse");
		Row("lane.exe", true, "0123456789ABCDEF0123456789abcdef", "refuse");
		Row("ArmaReforgerWorkbenchSteamDiag.exe", false, "", "");
		Row("lane.exe", false, "", "refuse");
		Row("ArmaReforgerWorkbenchSteamDiag.exe", true, "", "refuse");
		Row("ArmaReforgerWorkbenchSteamDiag.exe", true, "0123456789abcdef0123456789abcdef", ".armareforgerworkbenchsteamdiag.0123456789abcdef0123456789abcdef");
		string nonce;
		bool present = System.GetCLIParam("emcpRun", nonce);
		PrintFormat("RuntimeKeyProbe GetCLIParam present=%1 length=%2", present, nonce.Length());
	}
}
