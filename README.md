# enfusion-mcp-SyykoNT

enfusion-mcp-SyykoNT lets an AI agent help you mod Arma Reforger on Windows. It is an MCP (Model Context Protocol) server for modders and mission makers. Your agent can look up the 1.9 script API, read the game's packed data, and work with Workbench, the game client and the dedicated server.

It is a maintained fork of [steffenbk/enfusion-mcp-BK](https://github.com/steffenbk/enfusion-mcp-BK), updated for Reforger 1.9.

**Status:** version 0.17.0 was tested on 1.9.0.42 (stable) of Arma Reforger, Arma Reforger Tools and the dedicated server. See the [release notes](https://github.com/SyykoNT/enfusion-mcp-SyykoNT/releases/tag/v0.17.0) for what was tested, [Known issues](docs/KNOWN-ISSUES.md) for open bugs and the [changelog](CHANGELOG.md) for changes.

Not sure it fits? See [When to use something else](#when-to-use-something-else).

## Install

You need:

- Windows.
- Node.js 20.12 or newer.
- Arma Reforger and Arma Reforger Tools from Steam.
- An MCP client that can start a stdio server, such as Claude Code.
- For the `wb_*` tools, Workbench's NET API turned on (File > Options > General > Net API).

Add the server to your MCP client. For Claude Code, add it for yourself:

```powershell
claude mcp add enfusion-mcp-SyykoNT -e ENFUSION_PROJECT_PATH=C:\path\to\your\addons -- cmd /c npx -y enfusion-mcp-syykont
```

For a path with spaces, put quotes around the whole `-e` value:

```powershell
claude mcp add enfusion-mcp-SyykoNT -e "ENFUSION_PROJECT_PATH=$HOME\Documents\My Games\ArmaReforgerWorkbench\addons" -- cmd /c npx -y enfusion-mcp-syykont
```

To share it with a project, put it in the project's `.mcp.json`. Claude Code asks you to approve the server the first time you run `claude` there:

```json
{
  "mcpServers": {
    "enfusion-mcp-SyykoNT": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "enfusion-mcp-syykont"],
      "env": { "ENFUSION_PROJECT_PATH": "C:\\path\\to\\your\\addons" }
    }
  }
}
```

`ENFUSION_PROJECT_PATH` is the folder that holds your addon folders. Leave it out to use `Documents\My Games\ArmaReforgerWorkbench\addons`.

`npx` runs the latest npm release. This page describes the newest source, which can be ahead of that release.

`wb_launch` starts Workbench with a visible window.

### Run from source

Clone and build:

```powershell
git clone https://github.com/SyykoNT/enfusion-mcp-SyykoNT.git
cd enfusion-mcp-SyykoNT
npm ci
```

If PowerShell says running scripts is disabled, use `npm.cmd ci` or run the lines in Command Prompt.

`npm ci` installs and builds. Run it again after every `git pull`. If `NODE_ENV=production` is set, use `npm ci --include=dev`.

Then point the client at the build. The path must be absolute, because the client starts the server in your project folder:

```json
"command": "node",
"args": ["C:\\path\\to\\enfusion-mcp-SyykoNT\\dist\\index.js"]
```

npm 11 prints an `install-scripts` warning for esbuild during `npm ci`. This is expected, and you do not need to approve anything.

npm also reports audit findings, including some in runtime packages: zod, and the MCP SDK with the packages it brings in. Do not run `npm audit fix --force`. It installs versions the server is not tested with. The MCP SDK is pinned to 1.26.0 because from 1.30.0 on, replies to a wrong argument lose their usage hints. The zod fix needs zod 4.

### Update and uninstall

- To update from source, run `git pull`, then `npm ci`, then restart the client.
- To update with npx, restart the client. npx can then fetch a newer release.
- To stay on one npm version, put it in the args (`enfusion-mcp-syykont@<version>`). Change it when you want to update.
- To uninstall, remove the entry from your MCP config (`claude mcp remove enfusion-mcp-SyykoNT` for Claude Code). Delete the clone if you built one.

`%USERPROFILE%\.enfusion-mcp` holds your `config.json`, captures and server profiles. Every copy of the server on this account shares it. Delete it only if you want those gone too.

## Quick start

Ask the agent to run `env_check`. It shows what the server can reach, needs no Workbench and writes nothing. This is an excerpt of its reply, with paths shortened:

```
## Environment

- MCP build: 0.17.0+6a28c4d9, built 2026-12-15T16:37:32.841Z
✅ Game: ...\steamapps\common\Arma Reforger (v1.9.0.42)
✅ Game Diag exe (needed for game launch connect/world)
✅ Workbench: ...\Arma Reforger Tools\Workbench\ArmaReforgerWorkbenchSteamDiag.exe
✅ Dedicated server: ...\steamapps\common\Arma Reforger Server (v1.9.0.42)
❌ SteamCMD: not downloaded (server install does it)
✅ Crash logs folder: ...\My Games\Workbench Crash Logs
✅ Base-game resource database: 102082 resources with GUIDs

- Packed builds: ...\My Games\ArmaReforgerWorkbench\packed (created on first build)
- Server profile: ...\.enfusion-mcp\server-profile

## Running
- Workbench: no · NET API: not reachable (127.0.0.1:5775)
- Game: no
- Dedicated server: yes
```

Then ask for something new in 1.9, such as `api_search VehicleWheelEffectComponent`. This is the first of its three matches:

```
## VehicleWheelEffectComponent
Source: Arma Reforger API
Group: Vehicles
Inherits from: GameComponent
Direct subclasses: SCR_VehicleDustPerWheel

### Public Methods (16)
- proto external IEntity GetOwner ()
- proto external float GetWheelTemperature (int wheelIdx) -- Returns the wheel surface temperature in degrees Celcius. The burnout effect starts at 150 degrees
- proto external float GetWheelDust (int wheelIdx) -- Returns the dust factor on the wheel, in range [0, 1].
- proto external float GetWheelMud (int wheelIdx) -- Returns the mud factor on the wheel, in range [0, 1].
- proto external float GetBodyDust () -- Returns the mud factor on the body, in range [0, 1].
- proto external float GetBodyMud () -- Returns the mud factor on the body, in range [0, 1].
- proto external void SetWheelTemperature (int wheelIdx, float value) -- Set the wheel surface temperature in degrees Celcius The burnout effect starts at 150 degrees.
- proto external void SetWheelDust (int wheelIdx, float value) -- Set the dust factor on the wheel, in range [0, 1].
- proto external void SetWheelMud (int wheelIdx, float value) -- Set the mud factor on the wheel, in range [0, 1].
- proto external void SetBodyDust (float value) -- Set the dust factor on the body, in range [0, 1].
  ... and 6 more

Source file: Game/generated/Vehicles/VehicleWheelEffectComponent.c
Docs: https://community.bistudio.com/wikidata/external-data/arma-reforger/ArmaReforgerScriptAPIPublic/interfaceVehicleWheelEffectComponent.html
```

The index in the original enfusion-mcp-BK does not have this class.

`env_check` warns when your Arma Reforger Tools build is newer than the one the bundled API index was built from. That warning is expected.

To try the server safely before it acts on your own work, ask the agent to:

1. Make a scratch addon with `mod create`. It goes under the project path.
2. Start Workbench on that addon's `.gproj` with `wb_launch`.
3. Open a new world there.

## How it differs from enfusion-mcp-BK

BK is the base of this fork, and its tools are still here. Its script API index was scraped in February 2026, while Reforger 1.6 was live. The last commit on its default branch (2026-08-05) predates the 1.8 release.

BK starts Workbench on any live call. On a setup like the one in the COALITION guide, it can copy its scripts into a downloaded Workshop mod.

This fork re-tested BK's tools on 1.8.0.13 and 1.9.0.37 and fixed what failed. It also added build, server, watchdog and release tools for long modding sessions.

| | enfusion-mcp-BK 0.12.0 | enfusion-mcp-SyykoNT |
|---|---|---|
| Script API index | Scraped Feb 2026 (1.6 era), 8,693 classes | Rebuilt from the 1.9.0.37 docs, 9,119 classes |
| Tools | 54 | 91, plus 13 optional COALITION tools |
| Starting Workbench | Any `wb_*` call that finds it closed launches it | Only `wb_launch` starts it; it refuses installs, the Workshop cache and Workshop downloads |
| Compile errors | Read them in Workbench | `mod compile` runs Workbench headless and returns `file:line` |
| Blocking dialogs | The call times out after 10 s | The error names the dialog; a watcher answers Script Authorization and the leak assert by rule |
| Crash logs | Lost when the next Workbench start prunes old log folders | Copied to a crash logs folder first |
| File writes | Any absolute path the model passes | One write guard: a named addon only, never the game, Tools, Workshop or protected addons |
| Config overrides | No override tool | `config_override` and `economy` on a lossless parser that keeps `+` appends, quoting and line endings |
| Dedicated server and client | `server_config` writes a `server.json` | Start, join, stop and read logs, only for processes this server started |
| Before you publish | Run `wb_cleanup` by hand | `release_audit`, `addon_deps`, git hooks, and `mod pack` refuses packed handler scripts |
| Bundled prompts | "YOU ARE FULLY AUTONOMOUS" | Ask before closing Workbench, starting servers, downloads or deletes |
| Tests and CI | CI on Ubuntu, Node 20 and 22 | Run the suite with `npm test`; CI on Windows and Linux, Node 20 and 22 |

See [What changed since BK](docs/SINCE-BK.md) for the full list.

## Usage

| Goal | Tools | Docs |
|---|---|---|
| Look up the API, wiki, knowledge base or game files | `api_search`, `wiki_read`, `wb_knowledge`, `game_read`, `asset_search` | [Tools](docs/TOOLS.md#knowledge) |
| See what a prefab really contains across your mod stack | `resource_resolve` | [Tools](docs/TOOLS.md#knowledge) |
| Scaffold scripts, prefabs, configs, layouts and menus | `script_create`, `prefab`, `config_create`, `layout_recipe`, `menu_create` | [Tools](docs/TOOLS.md#files-and-generators) |
| Override vanilla configs, XP, ranks or supply costs | `config_override`, `economy` | [Tools](docs/TOOLS.md#files-and-generators) |
| Compile and pack without opening Workbench | `mod compile`, `mod pack`, `mod build` | [Tools](docs/TOOLS.md#build-and-test) |
| List compile errors with file, line and addon, from the open Workbench or from the files on disk | `script_check` | [Tools](docs/TOOLS.md#workbench-session) |
| Run a dedicated server and join it | `server`, `mission_server`, `game` | [Tools](docs/TOOLS.md#build-and-test) |
| Read script errors from any log | `script_errors`, `log_watch` | [Tools](docs/TOOLS.md#build-and-test) |
| Drive Workbench and the World Editor | `wb_launch`, `wb_entity_*`, `wb_layers`, `wb_save`, `wb_close` | [Tools](docs/TOOLS.md#workbench-session) |
| Keep an eye on a running Workbench | `wb_watch` (attaches by itself) | [Safety](docs/SAFETY.md#the-watcher) |
| Check an addon before a commit or Workshop publish | `release_audit`, `addon_deps`, `addon_git_guard`, `workshop_info` | [Tools](docs/TOOLS.md#release) |
| Compare saved entities, layers and mission headers across files or Git revisions | `world_diff` | [Tools](docs/TOOLS.md#release) |

### Settings

Every setting is optional, and most setups need only `ENFUSION_PROJECT_PATH`. The rest are in [Configuration](docs/CONFIGURATION.md).

- If an addon depends on local addons outside the project path, also set `ENFUSION_ADDONS_DIR`. See [Dependencies and `-addonsDir`](docs/CONFIGURATION.md#dependencies-and--addonsdir).
- To give the agent fewer tools, set `ENFUSION_TOOLSET`. See [Toolsets](docs/CONFIGURATION.md#toolsets).
- By default the server uses the stock Workbench on NET API port 5775. For one Workbench, leave the lane settings unset. A lane is a separate copy of Workbench with its own port, so that several agents can each use their own. See [NET API port and lanes](docs/CONFIGURATION.md#net-api-port-and-lanes).

The server keeps caches, server and client profiles, captures and launch records in `%USERPROFILE%\.enfusion-mcp`.

## COALITION mission making (off by default)

These 13 tools are for missions built on the [COALITION](https://www.coalitiongroup.net) Reforger Framework (CRF) and COALITION-Lobby. If you make missions for another community, skip this part. The tools stay off and change nothing else.

1. Set `ENFUSION_COALITION_TOOLS=on`, or ask your agent to enable COALITION mission making. Then restart the server.
2. Set up CRF as the [COALITION Mission Making Guide](https://www.coalitiongroup.net/mission-making-guide) describes.
3. Run `coalition_doctor` to check your PC against the guide.

| Goal | Tools |
|---|---|
| Check your setup | `coalition_doctor`, `server_params` |
| Check a mission | `mission_inspect`, `mission_validate`, `mission_qa_lint`, `mission_border`, `gearscript_inspect`, `mission_names` |
| Prepare a pull request | `mission_git`, `mission_preflight`, `mission_pr_draft`, `coalition_pr_synopsis` |
| Create a separate test addon | `mission_test_addon` |

`mission_git` with `fetch: true` updates refs in the CRF clone. Only `coalition_pr_synopsis` in `apply-pr` mode edits a live PR. Run it only when the user has said go for that PR in this conversation. Details are in [COALITION](docs/COALITION.md) and the [tool reference](docs/TOOLS.md#coalition).

## Safety

- The server writes only into an addon you name. It never writes into the game or Tools installs, the Workshop cache, Workshop downloads or addons in `ENFUSION_PROTECTED_ADDONS`.
- Only `wb_launch` starts an interactive Workbench.
- `wb_close`, `server stop` and `game stop` act only on processes this server started.
- `wb_launch` copies handler scripts into the addon it opens and keeps them out of git. Run `wb_cleanup` before you publish.
- Workbench's NET API listens on all network interfaces (`0.0.0.0`). Block inbound TCP on every NET API port in use (5775 by default) in the Windows firewall unless you need it.
- The server never publishes to the Workshop.

The full rules are in [Safety](docs/SAFETY.md).

## When to use something else

- **macOS or Linux only.** The build and test suite run there, but Workbench, the game and the server are Windows executables, so the live tools do nothing. For editing, use a VS Code Enforce Script extension such as [yuvalino/enscript](https://github.com/yuvalino/enscript).
- **You want the agent to act with no checks.** By design, this fork refuses some actions on unsaved worlds, other people's processes and Workshop folders.
- **Terrain sculpting or painting.** No tool does it. Reforger 1.9 removed the `WorldEditorAPI.ModifyHeightMap` and `ModifyLayers` calls.
- **Workshop publishing.** It stays a manual step in Workbench.

## Contributing

Open an [issue](https://github.com/SyykoNT/enfusion-mcp-SyykoNT/issues) first for anything bigger than a small fix.

Pull requests that fit:

- A bug fix with a test that fails without it.
- A tool reply that is wrong on 1.9.
- A knowledge base page corrected against the 1.9 game files.

Pull requests that don't fit:

- A writing tool that drops the write guard.
- A large change with no issue behind it.

Build and test steps are in [contributing.md](contributing.md). Scripts, the vehicle tuning server and the source layout are in [Development](docs/DEVELOPMENT.md).

## Credits and license

- [steffenbk/enfusion-mcp-BK](https://github.com/steffenbk/enfusion-mcp-BK), by steffenbk and Articulated7: the server, its Workbench handlers, the knowledge base and the generators.
- [MyckaelAutier/enfusion-mcp-ma](https://github.com/MyckaelAutier/enfusion-mcp-ma), by MyckaelAutier: the 1.8 update and the `mod` compile and pack, `server`, `game`, `economy`, `config_override`, `env_check` and `wb_close` tools, ported here as one credited commit.
- [SyykoNT](https://github.com/SyykoNT): this fork.

Not affiliated with Bohemia Interactive. MIT. See [LICENSE](LICENSE).
