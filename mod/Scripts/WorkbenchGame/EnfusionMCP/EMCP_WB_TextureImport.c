class EMCP_WB_TextureImportRequest : JsonApiStruct
{
	string action;
	string path;
	ref array<string> platforms = {};
	ref array<string> ancestors = {};
	int mips = -1;
	int colorSpace = -1;

	void EMCP_WB_TextureImportRequest()
	{
		RegV("action");
		RegV("path");
		RegV("platforms");
		RegV("ancestors");
		RegV("mips");
		RegV("colorSpace");
	}
}

class EMCP_WB_TextureConfiguration : JsonApiStruct
{
	string name;
	string className;
	string ancestor;
	int generateMips = -1;
	int colorSpace = -1;

	void EMCP_WB_TextureConfiguration()
	{
		RegV("name");
		RegV("className");
		RegV("ancestor");
		RegV("generateMips");
		RegV("colorSpace");
	}
}

class EMCP_WB_TextureImportResponse : JsonApiStruct
{
	string status = "refused";
	string message;
	string resourceId;
	ref array<ref EMCP_WB_TextureConfiguration> configurations = {};

	void EMCP_WB_TextureImportResponse()
	{
		RegV("status");
		RegV("message");
		RegV("resourceId");
		RegV("configurations");
	}
}

class EMCP_WB_TextureImport : NetApiHandler
{
	override JsonApiStruct GetRequest()
	{
		return new EMCP_WB_TextureImportRequest();
	}

	protected bool IsImagePath(string path)
	{
		path.ToLower();
		string drives = "abcdefghijklmnopqrstuvwxyz";
		if (path.Length() < 4 || drives.IndexOf(path.Substring(0, 1)) < 0)
			return false;
		string root = path.Substring(1, 2);
		if (root != ":/" && root != ":\\")
			return false;
		return path.EndsWith(".png") || path.EndsWith(".tga") || path.EndsWith(".tif") || path.EndsWith(".tiff") || path.EndsWith(".dds");
	}

	override JsonApiStruct GetResponse(JsonApiStruct request)
	{
		EMCP_WB_TextureImportRequest req = EMCP_WB_TextureImportRequest.Cast(request);
		EMCP_WB_TextureImportResponse resp = new EMCP_WB_TextureImportResponse();
		if (req.action != "read" && req.action != "set")
		{
			resp.message = "Expected read or set.";
			return resp;
		}
		if (!IsImagePath(req.path))
		{
			resp.message = "Expected an absolute image path.";
			return resp;
		}

		ResourceManager manager = Workbench.GetModule(ResourceManager);
		MetaFile meta;
		if (manager)
			meta = manager.GetMetaFile(req.path);
		if (!meta)
		{
			resp.message = "No meta for " + req.path;
			return resp;
		}
		BaseContainerList configs = meta.GetObjectArray("Configurations");
		if (!configs)
		{
			resp.message = "No Configurations in the meta.";
			return resp;
		}

		if (req.action == "set")
		{
			if (req.mips < -1 || req.mips > 1 || req.colorSpace < -1 || req.colorSpace > 2)
			{
				resp.message = "Invalid mips or colorSpace.";
				return resp;
			}
			if (!req.platforms || !req.ancestors || req.platforms.Count() != req.ancestors.Count())
			{
				resp.message = "Expected parallel platforms and ancestors.";
				return resp;
			}
			ref array<int> indexes = {};
			ref array<string> seen = {};
			for (int i = 0; i < configs.Count(); i++)
			{
				BaseContainer conf = configs.Get(i);
				string name = conf.GetName();
				int index = -1;
				for (int j = 0; j < req.platforms.Count(); j++)
				{
					if (req.platforms[j] != name)
						continue;
					if (index != -1)
					{
						resp.message = "Duplicate platform for configuration " + name;
						return resp;
					}
					index = j;
				}
				if (conf.GetClassName() == "EDDSResourceClass" || index < 0 || seen.Find(name) >= 0)
				{
					resp.message = "Unsupported or duplicate configuration " + name + " (" + conf.GetClassName() + ")";
					return resp;
				}
				seen.Insert(name);
				indexes.Insert(index);
			}
			for (int j = 0; j < req.platforms.Count(); j++)
			{
				if (seen.Find(req.platforms[j]) < 0)
				{
					resp.message = "Missing configuration " + req.platforms[j];
					return resp;
				}
			}
			if (configs.Count() == 0)
			{
				resp.message = "No configurations to set.";
				return resp;
			}
			for (int i = 0; i < configs.Count(); i++)
			{
				BaseContainer conf = configs.Get(i);
				conf.SetAncestor(req.ancestors[indexes[i]]);
				if (req.mips != -1)
					conf.Set("GenerateMips", req.mips == 1);
				if (req.colorSpace != -1)
					conf.Set("ColorSpace", req.colorSpace);
			}
			meta.Save();
			meta = manager.GetMetaFile(req.path);
			if (meta)
				configs = meta.GetObjectArray("Configurations");
			if (!meta || !configs)
			{
				resp.status = "error";
				resp.message = "Meta saved, but its configurations could not be read back.";
				return resp;
			}
		}

		resp.status = "ok";
		resp.resourceId = meta.GetResourceID();
		for (int i = 0; i < configs.Count(); i++)
		{
			BaseContainer conf = configs.Get(i);
			EMCP_WB_TextureConfiguration row = new EMCP_WB_TextureConfiguration();
			row.name = conf.GetName();
			row.className = conf.GetClassName();
			BaseContainer ancestor = conf.GetAncestor();
			if (ancestor)
				row.ancestor = ancestor.GetResourceName();
			bool mips;
			int colorSpace;
			if (conf.Get("GenerateMips", mips))
			{
				if (mips)
					row.generateMips = 1;
				else
					row.generateMips = 0;
			}
			if (conf.Get("ColorSpace", colorSpace))
				row.colorSpace = colorSpace;
			resp.configurations.Insert(row);
		}
		return resp;
	}
}
