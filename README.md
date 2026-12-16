# enfusion-mcp-SyykoNT

This MCP server lets your AI agent search Arma Reforger's scripts and game files, write mod files into your addon, and work in a running Workbench with you.

MCP is a standard way to give an AI agent more tools. You add this server to your agent's settings once. Then you ask in plain language: "Compile my addon and fix the errors", or "Play this world for a minute and tell me what broke".

Version 0.17.0 was tested on version 1.9.0.42 of Arma Reforger, Arma Reforger Tools, and the dedicated server.

## Is it for you?

You need:

- Windows
- Arma Reforger and Arma Reforger Tools, both from Steam
- [Node.js](https://nodejs.org/) 20.12 or newer
- An AI agent that can run a local MCP server, such as Claude Code, Codex, or Claude Desktop

You don't need to write code to set it up.

The server doesn't sculpt or paint terrain, and it never publishes to the Workshop. You still do both in Workbench. On macOS and Linux, the tools for Workbench, the game, and the dedicated server don't work.

## Why switch from enfusion-mcp-BK

This is a fork of [enfusion-mcp-BK](https://github.com/steffenbk/enfusion-mcp-BK) 0.12.0, the newest BK release as of December 2026. Every one of BK's 54 tools is still here, and about 90 tools are on by default.

| When your agent needs to | enfusion-mcp-BK | This fork |
|---|---|---|
| Check that scripts compile | Shows the end of the build output | Lists each error by file and line (`script_check`, `mod compile`) |
| Find out what went wrong | Can't read logs | Reads Workbench, game, and server logs (`log_read`, `script_errors`) |
| Test a change | Starts and stops Play | Runs a Play test and returns pass or fail (`wb_play_test`), or starts a local server and game clients (`server`, `mission_server`, `game`) |
| See the result | Can't take screenshots | Gets images of the viewport and of Workbench windows (`capture_viewport`, `capture_screenshot`) |
| Get past a Workbench popup | The call times out | The reply names the popup and the next step |
| Change a base game value | Copies the whole file into your addon | Can also write an override with only your changes (`config_override`, `economy`) |
| Look up the script API | 8,693 classes, from February 2026 | 9,119 classes, from 1.9.0.37 |
| Check an addon before you publish | Validates its files and references | Also checks git, dependencies, shared GUIDs, and leftover files (`release_audit`, `addon_deps`) |
| Write files | Writes to any folder the agent names | Writes mod files only into the addon you name, never into the game, the Tools, or a Workshop download |

[What changed since enfusion-mcp-BK](docs/SINCE-BK.md) has the full list.

## Install

1. Start Workbench, open **File > Options > General**, and turn on **Net API**. Your agent talks to Workbench through it.

2. Add the server to your agent.

	**Claude Code:** run this in a terminal.

	```powershell
	claude mcp add --scope user enfusion-mcp-SyykoNT "--" npx -y enfusion-mcp-syykont
	```

	**Codex:** run this in a terminal.

	```powershell
	codex mcp add enfusion-mcp-SyykoNT "--" npx -y enfusion-mcp-syykont
	```

	**Claude Desktop:** open **Settings > Developer > Edit Config** and add the entry below. Many other clients read the same `mcpServers` format.

	```json
	{
		"mcpServers": {
			"enfusion-mcp-SyykoNT": {
				"command": "npx",
				"args": ["-y", "enfusion-mcp-syykont"]
			}
		}
	}
	```

3. Restart your agent. The first start downloads the server, which takes about 73 MB on disk. If your agent stops waiting before the download ends, restart it again.

4. Ask your agent: "Run `env_check` and tell me what is missing."

`env_check` should find the game, Workbench, and your addons. The dedicated server and SteamCMD are optional. A warning that your Tools build differs from the API index or the wiki is expected. If a path is wrong, see [Settings you may need](#settings-you-may-need).

### If you use enfusion-mcp-BK now

1. Remove the BK entry from your agent's settings. With both servers on, your agent sees two copies of every BK tool.
2. Add this server with the steps above.
3. Save your work and close Workbench.
4. Ask your agent to open your addon with `wb_launch`. It replaces the handler scripts that BK put in the addon.

Three things work differently from BK:

- Only `wb_launch` opens Workbench. In BK, any `wb_*` call opened it.
- Tools that write mod files need the name of your addon. They never pick one for you.
- A misspelled argument or addon name is an error. It is no longer ignored.

### Update or remove

- To update, restart your agent. `npx` checks for a new version each time it starts the server.
- To stay on one version, use `enfusion-mcp-syykont@0.17.0` as the package name.
- To remove the server, delete its entry from your agent's settings. In Claude Code, run `claude mcp remove --scope user enfusion-mcp-SyykoNT`. Your settings and screenshots stay in `.enfusion-mcp` in your Windows user folder until you delete that folder.

## Try these first

Put the name of your addon in place of `MyMod`. The first three requests only read.

- "Find the script class for vehicle damage and list its methods."
- "Show every value that `MyMod` changes in the M16A2 prefab, and the file that each value comes from."
- "Audit `MyMod` and tell me what to fix before I publish it."
- "Open `MyMod` in Workbench, check that its scripts compile, and list the errors by file and line."
- "Run a 60 second Play test of the open world. Show me a screenshot and any script errors."

The server also has three guided prompts: `create-mod`, `modify-mod`, and `server-mod`. In Claude Code they appear in the `/` menu.

## What your agent can do

| Job | Examples |
|---|---|
| [Look things up](docs/TOOLS.md#knowledge) | Search the script API, 274 bundled wiki pages, game assets, and text inside `.pak` files. See which addon sets each value of a prefab. |
| [Write mod files](docs/TOOLS.md#files-and-generators) | Create addons, scripts, prefabs, configs, UI layouts, menus, and Conflict scenarios. Override XP, ranks, and arsenal costs. |
| [Build and test](docs/TOOLS.md#build-and-test) | Compile and pack an addon, run a dedicated server, join it with game clients, and read the logs. |
| [Drive Workbench](docs/TOOLS.md#workbench-session) | Open an addon, reload scripts, start and stop Play, take screenshots, and report popups. |
| [Edit the world](docs/TOOLS.md#world-editor) | Place, move, and inspect entities. Edit components, layers, and prefabs. |
| [Prepare a release](docs/TOOLS.md#release) | Audit an addon, check its dependencies, and compare two versions of a world. |

## Before you let it edit

- **Start with a scratch addon.** Ask your agent to create a new addon and try things there before it works on yours.
- **Keep your addon in git.** Commit before each session, so that you can undo what the agent writes.
- **Remove the handler scripts before you publish.** `wb_launch` copies them into `Scripts/WorkbenchGame/EnfusionMCP/` in your addon, and they would ship with your mod. Ask your agent to run `wb_cleanup`. `mod pack` and `mod build` refuse to run while the scripts are there.
- **Close port 5775 to other computers.** Workbench's Net API has no password and listens on every network connection of your PC. To block it, run this in PowerShell as administrator:

	```powershell
	New-NetFirewallRule -DisplayName "Block Workbench Net API" -Direction Inbound -Protocol TCP -LocalPort 5775 -Action Block
	```

	If you run Workbench on other Net API ports, block those too.

- **Let your agent start Workbench.** Play tests, screenshots, and live compile checks work only in a Workbench that `wb_launch` started. `wb_close`, `server stop`, and `game stop` end only what this server started.
- **Know which popups the server answers for you.** In a Workbench that it started, the server says Yes to "Script Authorization Required" for scripts from the addons you loaded. It leaves a request to run a program open, and your agent can answer that one with `wb_watch`. To turn the automatic answers off, set `scriptAuth` to `"off"` in `config.json`.

[Safety](docs/SAFETY.md) has the full rules.

## Settings you may need

Every setting is optional. Put yours in `.enfusion-mcp\config.json` in your Windows user folder, and every agent on your account uses them. Write each backslash twice:

```json
{
	"workbenchPath": "D:\\SteamLibrary\\steamapps\\common\\Arma Reforger Tools",
	"projectPath": "D:\\Reforger\\Projects"
}
```

| Key | Set it when |
|---|---|
| `workbenchPath` | Arma Reforger Tools is not in the default Steam folder on `C:`. The server then looks for the game next to it. |
| `projectPath` | Your addon folders are not in `Documents\My Games\ArmaReforgerWorkbench\addons`. |
| `addonsDir` | Your addon depends on other local addons. List the folders that hold them in one string, separated by commas. |
| `protectedAddons` | The server must never change some addons, such as a shared framework. Give a list of folder names, IDs, or GUIDs, such as `["MyFramework"]`. |

Every tool description takes up space in your agent's context. To load fewer tools, set the environment variable `ENFUSION_TOOLSET` to `core` (33 tools), `modding` (74 tools), or `missions` (59 tools). In Claude Code, remove the server and add it again with this command:

```powershell
claude mcp add --scope user enfusion-mcp-SyykoNT -e ENFUSION_TOOLSET=modding "--" npx -y enfusion-mcp-syykont
```

[Configuration](docs/CONFIGURATION.md) has every setting. It also explains how several agents can share one server, and how to run several copies of Workbench.

## COALITION missions

The server has 13 more tools for missions built on the [COALITION](https://www.coalitiongroup.net) Reforger Framework and COALITION-Lobby. They are off by default. If you make missions for another community, skip this section.

1. Add `"coalitionTools": true` to `config.json` and restart your agent.
2. Set up the framework as the [COALITION Mission Making Guide](https://www.coalitiongroup.net/mission-making-guide) describes.
3. Ask your agent to run `coalition_doctor`, which checks your PC against the guide.

In `apply-pr` mode, `coalition_pr_synopsis` can change a live pull request. Let your agent use that mode only for a pull request that you have approved. [COALITION mission making](docs/COALITION.md) covers each tool. These tools are unofficial and are not endorsed by COALITION.

## Run from source

You only need this to change the server or to try code that is not released yet.

```powershell
git clone https://github.com/SyykoNT/enfusion-mcp-SyykoNT.git
cd enfusion-mcp-SyykoNT
npm ci
```

If PowerShell says that running scripts is disabled, use `npm.cmd ci`. `npm ci` also builds the server. Then set `command` to `node` in your agent's settings, and give the full path of the build:

```json
"command": "node",
"args": ["C:\\path\\to\\enfusion-mcp-SyykoNT\\dist\\index.js"]
```

Don't run `npm audit fix --force`. It installs versions that the server is not tested with.

To update, run `git pull` and `npm ci`, and then restart your agent. [Contributing](contributing.md) has the build and test steps, and [Development](docs/DEVELOPMENT.md) has the scripts and the source layout.

## Get help

- [Known issues](docs/KNOWN-ISSUES.md) lists open bugs and [troubleshooting steps](docs/KNOWN-ISSUES.md#troubleshooting).
- To report a bug, [open an issue](https://github.com/SyykoNT/enfusion-mcp-SyykoNT/issues). Include the output of `env_check`, the tool that failed, and what you expected.
- The [changelog](CHANGELOG.md) lists what changed in each version.

## Credits and license

- [enfusion-mcp-BK](https://github.com/steffenbk/enfusion-mcp-BK), by steffenbk and Articulated7: the server this fork is built on, its Workbench handler scripts, the knowledge base, and the generators.
- [enfusion-mcp-ma](https://github.com/MyckaelAutier/enfusion-mcp-ma), by MyckaelAutier: the Arma Reforger 1.8 update, `mod` compile and pack, and the first versions of `server`, `game`, `economy`, `config_override`, `env_check`, and `wb_close`.
- [SyykoNT](https://github.com/SyykoNT): this fork.

This project is not affiliated with Bohemia Interactive. It is released under the [MIT License](LICENSE).
