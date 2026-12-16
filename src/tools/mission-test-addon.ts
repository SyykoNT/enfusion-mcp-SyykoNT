import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { Config } from "../config.js";
import { generateGuid } from "../formats/guid.js";
import { generateGproj } from "../templates/gproj.js";
import { CRF_GUID, LOBBY_GUID } from "../utils/coalition-paths.js";
import { ancestorGproj, assertWritable, inHandlerFolder, sameRealPath, validateEnforceIdentifier, validateFilename } from "../utils/safe-path.js";
import { writeNewFiles } from "../utils/write-new-files.js";
import { helper } from "../watchdog/win-helper.js";

function templates(name: string, missionClass?: string) {
  const tag = name.toUpperCase();
  return [
    { path: "README.md", content: `# ${name} test hooks

Mount this addon only in a test run. Add its parent folder to \`-addonsDir\`
and \`${name}\` to \`-addons\`. Confirm \`Adding relative directory ... under name ${name}\`
in the run log; a gproj scan line alone does not mean the addon was mounted.
Never add this addon to CRF's \`addon.gproj\` or copy its files into the mission.

| Tag | Purpose |
| --- | --- |
| \`[${tag}_SELFCHECK]\` | START, case PASS or FAIL, and DONE with the totals |
| \`[${tag}_PROBE]\` | Test observations |
| \`[${tag}_LOAD]\` | Synthetic-load status |

The example self-check runs on the server at game start. It proves only that
the hook ran. Put each real case in the self-check or probe slot according to
what it calls, and record its destination when moving it out of a mission.

Launch switch: \`-${name}SyntheticLoad=<count>\` (default 0). A positive
count calls the synthetic-load slot, which logs SKIP until a seam is supplied.
The slot can use pure rules or server-side spawns and timers without a player.
A path requiring a connected player controller (such as CRF travel) needs an
explicit mission or CRF seam; the scaffold does not provide one.
` },
    { path: `Scripts/Game/${name}SelfCheck.c`, content: `class ${name}SelfCheck
{
	protected static int s_Passed;
	protected static int s_Failed;

	static void Run()
	{
		s_Passed = 0;
		s_Failed = 0;
		Print("[${tag}_SELFCHECK] START");
		Expect("hook reached", true, "replace with a mission check");
		Print(string.Format("[${tag}_SELFCHECK] DONE passed=%1 failed=%2", s_Passed, s_Failed));
	}

	static void Expect(string caseName, bool ok, string detail)
	{
		if (ok)
		{
			s_Passed++;
			Print(string.Format("[${tag}_SELFCHECK] PASS %1: %2", caseName, detail));
		}
		else
		{
			s_Failed++;
			Print(string.Format("[${tag}_SELFCHECK] FAIL %1: %2", caseName, detail));
		}
	}
}
` },
    { path: `Scripts/Game/${name}Probe.c`, content: `class ${name}Probe
{
	static void Log(string what)
	{
		Print(string.Format("[${tag}_PROBE] %1", what));
	}
}
` },
    { path: `Scripts/Game/${name}SyntheticLoad.c`, content: `class ${name}SyntheticLoad
{
	static void Start(int count)
	{
		Print("[${tag}_LOAD] SKIP no seam");
	}
}
` },
    { path: `Scripts/Game/${name}Hooks.c`, content: `modded class SCR_BaseGameMode
{
	protected bool m_${name}TestHooksRan;

	override protected void OnGameStart()
	{
		super.OnGameStart();
		if (!Replication.IsServer() || m_${name}TestHooksRan)
			return;

		m_${name}TestHooksRan = true;
		${name}SelfCheck.Run();
		string loadCount;
		if (!System.GetCLIParam("${name}SyntheticLoad", loadCount))
			loadCount = "0";

		int count = loadCount.ToInt();
		if (count > 0)
			${name}SyntheticLoad.Start(count);
	}
}
` },
    ...(missionClass ? [{ path: `Scripts/Game/${name}MissionHooks.c`, content: `modded class ${missionClass}
{
	// Put mission-specific overrides here and call super in each one.
}
` }] : []),
  ];
}

const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });

export function registerMissionTestAddon(server: McpServer, config: Config): void {
  server.registerTool("mission_test_addon", {
    description: "Create a separate test-only Coalition addon with self-check, probe and synthetic-load hooks. Does not mount or run it.",
    inputSchema: {
      name: z.string().describe("New addon ID, folder and script prefix (Enforce identifier)."),
      parentDir: z.string().describe("Absolute path to an existing folder outside any addon."),
      missionClass: z.string().optional().describe("Mission class to extend in an optional hook stub."),
    },
  }, async ({ name, parentDir, missionClass }) => {
    const left: string[] = [];
    try {
      validateEnforceIdentifier(name);
      validateFilename(name);
      if (missionClass !== undefined) validateEnforceIdentifier(missionClass);
      if (!isAbsolute(parentDir) || (process.platform === "win32" && !/^[A-Za-z]:[/\\]/.test(parentDir))) {
        throw new Error("parentDir must be an absolute local folder path.");
      }
      const parent = resolve(parentDir);
      const checkParent = () => {
        for (let dir = parent; ; dir = dirname(dir)) {
          const stat = entry(dir);
          if (stat?.isSymbolicLink()) throw new Error(`Refused: linked parent: ${dir}`);
          if (!stat?.isDirectory()) throw new Error(`parentDir must be an existing folder: ${dir}`);
          if (dirname(dir) === dir) break;
        }
        const real = realpathSync.native(parent);
        if (relative(parent, real) !== "") throw new Error(`Refused: linked or differently spelled parent: ${parent}`);
        const outer = ancestorGproj(real, true);
        if (outer) throw new Error(`Refused: ${parent} is inside the addon ${dirname(outer)} (${outer}).`);
        return real;
      };
      const mountDir = checkParent();
      const addon = join(mountDir, name);
      const gproj = join(addon, "addon.gproj");
      const files = templates(name, missionClass).map(f => ({ ...f, path: join(addon, f.path) }));
      const paths = [gproj, ...files.map(f => f.path)];
      const checkPaths = () => assertWritable({ ...config, projectPath: "" }, addon, addon, ...paths);
      checkPaths();
      if (entry(addon)) throw new Error(`Target already exists: ${addon}`);
      if (inHandlerFolder(addon) || sameRealPath(addon, config.projectPath)) throw new Error(`Refused addon location: ${addon}`);
      const protectedIds = (config.protectedAddons ?? []).map(p => p.toUpperCase());
      if (protectedIds.includes(name.toUpperCase())) throw new Error(`Refused protected addon name: ${name}`);
      let guid: string;
      do { guid = generateGuid(); }
      while (["58D0FB3206B6F859", CRF_GUID, LOBBY_GUID, ...protectedIds].includes(guid));
      const project = generateGproj({ name, title: `${name} test hooks`, guid, dependencies: [CRF_GUID, LOBBY_GUID] });

      if (checkParent() !== mountDir) throw new Error(`Parent changed: ${parent}`);
      mkdirSync(addon);
      left.push(`Folder left in place: ${addon}`);
      const created = entry(addon);
      const checkAddon = () => {
        const current = entry(addon);
        if (!created || !current?.isDirectory() || current.dev !== created.dev || current.ino !== created.ino ||
            realpathSync.native(addon) !== addon) throw new Error(`New addon folder changed: ${addon}`);
      };
      const beforeProject = () => {
        if (checkParent() !== mountDir) throw new Error(`Parent changed: ${parent}`);
        checkAddon();
        checkPaths();
        if (entry(gproj)) throw new Error(`File already exists: ${gproj}`);
      };
      let projectId: { dev: bigint; ino: bigint };
      if (process.platform === "win32") {
        const r = await helper.createFile(gproj, Buffer.from(project), beforeProject);
        if ("refusal" in r) throw new Error(r.refusal);
        if ("unavailable" in r) throw new Error(r.unavailable);
        if ("unknown" in r) throw new Error(`${r.unknown}; outcome unknown: ${gproj} may have been created.`);
        if (!r.created) throw new Error(`Refused: ${gproj}: ${r.error}`);
        left.push(`File left in place: ${gproj}`);
        if (!r.dev || !r.ino || r.error) throw new Error(r.error ?? `File identity unavailable: ${gproj}`);
        projectId = { dev: BigInt(r.dev), ino: BigInt(r.ino) };
      } else {
        beforeProject();
        const fd = openSync(gproj, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY);
        left.push(`File left in place: ${gproj}`);
        try {
          projectId = fstatSync(fd, { bigint: true });
          writeFileSync(fd, project);
        } finally { closeSync(fd); }
      }
      const checkProject = () => {
        checkAddon();
        const current = entry(gproj);
        if (!current?.isFile() || current.dev !== projectId.dev || current.ino !== projectId.ino) {
          throw new Error(`New project file changed: ${gproj}`);
        }
      };
      checkProject();
      await writeNewFiles(config, addon, files);
      left.push(...files.map(f => `File left in place: ${f.path}`));
      checkProject();
      return { content: [{ type: "text", text: [
        `Created test addon ${name}`,
        `gproj: ${gproj}`,
        `ID: ${name}`,
        `GUID: ${guid}`,
        `-addonsDir: ${mountDir}`,
        `-addons: ${name}`,
        "Files:",
        ...paths,
      ].join("\n") }] };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: [(e as Error).message, ...left].join("\n") }] };
    }
  });
}
