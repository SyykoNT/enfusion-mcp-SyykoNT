# What changed since enfusion-mcp-BK

This fork starts at enfusion-mcp-BK `0acfa88` (0.12.0, 2026-08-05). That was still the newest commit on BK's `main` on 2026-12-15. Version 0.17.0 is 509 commits later (`git rev-list --count 0acfa88..v0.17.0`). The script API index is rebuilt for 1.9.0.37.

**(ma)** marks a tool that came from [enfusion-mcp-ma](https://github.com/MyckaelAutier/enfusion-mcp-ma) by MyckaelAutier. Those tools were ported in one credited commit. Each marked bullet says what the tool does and what this fork changed in it. The same commit brought the 1.8 API index and the 1.8 fixes to the recipes, the knowledge base and the script templates. Everything else on this page was written and tested in this fork.

## New tools

BK has 54 tools, and all 54 names are still here. Version 0.17.0 adds 53:

| Area | New tools |
|---|---|
| Search and read | `audio_inspect`, `pak_extract`, `pak_search_text`, `resource_resolve`, `workshop_lookup` |
| Change files | `config_override`, `economy`, `layer_edit` |
| Build, test and logs | `env_check`, `game`, `log_read`, `log_sessions`, `log_watch`, `mission_server`, `script_check`, `script_errors`, `server`, `wb_play_test` |
| Workbench | `wb_close`, `wb_handlers`, `wb_native_probe`, `wb_texture_import`, `wb_watch` |
| Screenshots and popups | `capture_screenshot`, `capture_sequence`, `capture_viewport`, `capture_windows`, `wb_control_action`, `wb_controls`, `wb_dialog_action`, `wb_dialogs`, `wb_layout_preview` |
| Release | `addon_deps`, `addon_git_guard`, `release_audit`, `workshop_publish`, `world_diff` |
| Off unless `ENFUSION_RUNTIME_CALLS=1` | `runtime_call`, `runtime_inspect`, `wb_diag_menu` |
| Off unless `ENFUSION_COALITION_TOOLS=on` | 13 tools for COALITION missions, listed in [COALITION](COALITION.md#tools) |

Two of these are limited in 0.17.0. `wb_control_action` refuses every action. `workshop_publish` needs `ENFUSION_WORKSHOP_PUBLISH=1`, and then it only previews an update and uploads nothing.

## The re-test

On Workbench 1.8.0.13, 27 BK tool calls that worked in real sessions and 17 enfusion-mcp-ma additions were re-tested. Of the 44 checks, 40 passed, 3 were partial and 1 did not apply. That one covered the npm package and Claude Code plugin, which this fork did not ship then.

Version 0.15.0 was then tested on 1.9.0.37, and version 0.17.0 on 1.9.0.42. The [0.15.0](https://github.com/SyykoNT/enfusion-mcp-SyykoNT/releases/tag/v0.15.0) and [0.17.0](https://github.com/SyykoNT/enfusion-mcp-SyykoNT/releases/tag/v0.17.0) release notes list what each test covered. Failures were fixed or written up in [Known issues](KNOWN-ISSUES.md).

## Arma Reforger 1.9

- `api_search` uses an index rebuilt from the 1.9.0.37 script API docs. It has 9,119 classes, against the 8,693 that BK scraped in February 2026. Since 1.8, 153 classes were added and 18 were removed. The `WorldEditorAPI` heightmap and layer calls were removed too.
- `scenario_create_conflict` writes what 1.9.0.37 reads. The mission header names the new world as `{GUID}Worlds/<name>.ent` with its own `.meta`. Every MOB gets the HQ flags, and each base gets its starting faction. The tool refuses fewer than 2 MOBs. When the parent world has no AIWorld, the tool adds one. It no longer writes template properties that 1.9 does not declare.
- The tuning server reads and writes the 1.9 vehicle schema: engine, tyre model (Pacejka 2002 or Pacejka '94), axles and differentials. It reads the installed paks when there is no extracted folder.
- `wb_layers`, `wb_entity_inspect` and `wb_entity_modify` handle the empty rows that 1.9 packs into replies, name each layer, and read held property values.
- The supply, HQ, radio and rank pages of the knowledge base were checked against the 1.9.0.37 scripts and game mode prefab.

## Starting and stopping things

- Only `wb_launch` opens Workbench to work in. `mod` compile, pack and build and headless `script_check` start their own run without a window and end it. Previously, any `wb_*` call that found Workbench closed launched it. With no default mod, it picked the first addon with a `.gproj`.
- `wb_launch` refuses the game and Tools installs, the Workshop cache and Workshop downloads. Previously, it could write handler scripts into a downloaded Workshop mod.
- `wb_launch` names the Workbench that already holds the NET API port (PID, project, who started it) and refuses to open a different project there.
- `wb_launch` refuses a GUI start below 4 GB of free memory and warns below 9 GB. A GUI Workbench held 4.3 to 8.9 GB on the PC where this was measured.
- `wb_launch` refuses a launch that would load two copies of one addon GUID from different folders.
- `wb_launch`, `mod` and headless `script_check` stop early on a missing dependency and name it.
- `wb_launch` stops waiting when the Workbench it started exits, instead of waiting for the 90 s timer to end.
- `wb_launch` takes a `worldPath` and opens that world in the World Editor at start.
- `wb_launch` and `mod` pass the folders in `ENFUSION_ADDONS_DIR` and per-call `addonsDirs` as `-addonsDir`, so addons that depend on other local projects load.
- `wb_launch` and headless `mod` runs report to Steam as Arma Reforger Tools (app 1874910).
- `wb_close` **(ma)** saves the world and exits Workbench. This fork made it exit in edit mode and open no Save As dialog for a world without a file. It closes only a Workbench whose `wb_launch` ownership record matches, so this MCP server or one that has ended must have started it. By default, it leaves Workbench open when it cannot confirm the save or a clean world. `save=false` discards the edits.
- `server stop` and `game stop` act only on dedicated servers and game clients that this MCP server started, never on the user's own game.
- When a Workbench process exists but its NET API does not answer, the MCP server reports it and starts no second copy.

## Workbench reliability

- The `wb_watch` watcher attaches by itself to the Workbench on the NET API port, whoever started it. It reports a blocking dialog, a hang or an unfinished script reload in its own status and in the footer of every live tool of a session on that Workbench's port. A crash shows in `wb_watch status`, not in the footer.
- The watcher presses a button only in a Workbench that `wb_launch` started, from this session or one that has ended. In any other Workbench it only reports.
- The watcher answers "Script Authorization Required" by rule (`ENFUSION_SCRIPT_AUTH`). It says Yes for scripts from loaded addons. It leaves a request to run a program open, and the agent answers that one with `wb_watch answer`. It never uses `-scriptAuthorizeAll` or No to All.
- The watcher presses Ignore on the diag build's "Resources are leaking!" assert, which otherwise blocks every reload.
- The watcher reports profile settings blocks that disappear between Workbench runs.
- When a Workbench crashes, its `crash.log`, dumps and logs are copied to `ENFUSION_CRASH_LOGS_DIR`. Finished runs that crashed are also copied before any Workbench start, because Workbench deletes old log folders when it starts.
- After a crash, the MCP server closes only that Workbench's own CrashReporter. The watcher must have recorded the CrashReporter's start time while that Workbench was still running and owned. The MCP server never closes one while [per-profile ownership is active](SAFETY.md#the-watcher).
- A timeout reply names the open dialog (title, text, buttons) instead of only saying "timed out". This works for the Workbench on this session's port, when this session owns the process that did not answer. If the timeout finds no such Workbench, but finds the CrashReporter of a run that `wb_launch` recorded on the port, the reply says that Workbench appears to have crashed.
- The unsaved-world guard refuses an `.ent` open that would raise Workbench's "Loading world" prompt. It was matched against what 1.9.0.37 prompts for. The guard also refuses a `.gproj` open through `wb_open_resource` or `wb_projects` before it is sent, because 1.9 refuses that open and the world is unstable afterwards.
- The refused-open guard starts when Workbench refuses an open. The state-reading tools then refuse until a `.ent` opens or Workbench restarts. In the recorded checks, a state read at that point crashed Workbench in 3 of 3 runs.
- `wb_save` refuses a save that would open a dialog (unnamed world, prefab edit mode, a world in the game, Tools or Workshop folders). It also refuses a world in a protected addon. It lists the files it wrote.
- `wb_state` reports play mode correctly, so `wb_stop` works again.
- `wb_reload` reads the outcome from `console.log`. It refuses during Play and when the world has unsaved changes. Previously, it reported "Reload Complete" without a check.
- `wb_prefabs locate` sends the fields the handler reads. Previously, Workbench searched every mounted folder and stopped responding for about five minutes.
- `wb_layers` creates layers and sets the active layer through the documented sub-scene calls, and confirms the result by reading it back.
- `wb_entity_create` uses the `layerPath` you give and refuses a layer that does not exist. Previously, the entity went to another layer.
- `wb_entity_select getSelected` reads the list the handler sends. Previously, it always said no entities were selected.
- `wb_execute_action` blocks World Editor File,Save in any spelling, and runs menu actions that need no world.
- `wb_launch` replaces missing or stale handler scripts and names the files. `wb_connect` reports stale ones without writing.
- `wb_handlers` installs, removes or checks the MCP server's own `EMCP_*` handler scripts in one addon, on request.
- `wb_cleanup` removes only `EMCP_*` handler files and reports what it removed. Previously, it could also remove other scripts in that folder.

## Build, test and servers

- `mod compile` **(ma)** runs Workbench headless and returns each error as `file:line`. This fork fixed the log lookup when Documents is on OneDrive, so the errors are listed.
- `script_check` compiles the scripts and lists each error with its file, line and addon. It reloads an open Workbench that `wb_launch` started, or runs Workbench headless when none is open.
- `wb_play_test` runs one Play test and watches the log for script errors and for patterns you choose. It returns a verdict such as `pass`, `fail` or `timeout`.
- `mod pack` and `mod build` **(ma)** pack an addon headless. This fork made them check the addon and output folder before Workbench starts, refuse to pack handler scripts, and list the resulting `data.pak`.
- When a headless run is stuck on a dialog that nobody answers, the MCP server ends that run's own process and no other. The result names the dialog.
- `server` **(ma)** installs, starts and stops a dedicated server, and shows its status and logs. It validates the config against the game's own `DSConfigSchema.json`. This fork added `-server` mode for local addons so that the client can join, a `127.0.0.1` bind, a `bindAddress` setting, `cpuMask`, and a start that waits for the online line. This fork also keeps downloads out of the Workshop cache with `-addonDownloadDir`, and refuses flags that the tool sets itself or that write elsewhere.
- `mission_server` runs a mission world from an unpacked addon on a local dedicated server without Workbench, the way the Dedicated Server Tool does. It can also start game clients that join the server. Each client needs 4 GB of free memory. The server and each client can be pinned to their own cores.
- `game` **(ma)** has a `launch` action that takes addons, a server to connect to, and a world. This fork added `{GUID}Missions/Name.conf` mission headers, and `game stop` stops only clients it started.
- `game`, `server` and `mission_server` report the recorded PID and OS creation time in launch replies, when available. No background watcher follows these processes. Use status, the original run logs and the matching `stop` action.
- Dedicated servers and game clients that this MCP server starts run with `-noThrow`. Status replies still show the first logged script exception in full.
- `script_errors` groups runtime errors from Workbench, client and server logs. Each group has a count, the first and last time, and the addon that owns the top frame.
- `log_watch` waits for patterns in any of those logs, or scans for them, and returns a cursor to resume from.
- `log_sessions` lists the log folders of Workbench, the game and servers. `log_read` pages through one log with level and text filters.
- `env_check` **(ma)** checks the setup and says what to set for anything missing. This fork added the build stamp, the game and server versions read from their exe files, and the crash logs folder.

## Files and data

- Every file-writing tool uses the same write guard and writes only into a named addon. The guard always refuses the game and Tools installs, the Workshop cache, Workshop downloads, `ENFUSION_FORBIDDEN_DIRS` and `ENFUSION_PROTECTED_ADDONS`. Previously, any absolute path the model passed was accepted.
- The Enfusion text parser was rewritten to be lossless. A read-only run over 29,863 base-game and addon text files found no token changes. The parser refuses 3 malformed files with a line number.
- `config_override` **(ma)** overrides any config or prefab, and `economy` **(ma)** overrides XP, ranks and costs. This fork limited both to a named addon and moved them to the new parser, so they keep `+` appends, quoting, line endings and the final newline. `config_override` refuses to rewrite an override file that has comments, because the comments would be lost.
- `resource_resolve` merges a prefab's inheritance chain and every same-path override from the base game, the Workshop cache and your projects. It names the addon and file behind each value.
- `pak_search_text` searches text inside the `.pak` files of the game and of installed addons. `pak_extract` saves one file from them unchanged.
- `audio_inspect` reads sound files offline. It lists events, samples, signals and the prefabs that use them.
- `layer_edit` edits a saved `.layer` file. It shows a preview first and leaves every other byte as it was.
- `wb_entity_modify` and `wb_prefabs` add, remove and set array items, also in nested arrays. An edit to a prefab instance stays on the instance.
- `wb_texture_import` imports a PNG, TGA, TIF or DDS image with a preset for its use, such as `ui`, `color` or `normal`.
- `game_read` pages long files byte for byte and reads one addon's own files. It answers `X.meta` from the resource database, because packed addons ship no `.meta`.
- `wiki_read` and `wb_knowledge` take a page URL or title and return long pages in parts.
- `prefab create` writes a real child prefab with a full `.meta`.
- `script_create` templates set the event mask so that `EOnInit` runs. Generated overrides of non-void methods return `super`, so the generated script compiles.
- `asset_search` no longer shows an all-zero GUID for scripts.
- A remote scraper run with missing pages fails instead of writing a partial index.

## Screenshots, popups and live values

- `capture_viewport` returns a picture of the World Editor viewport during Play.
- `capture_windows` lists the windows of the Workbench, game clients and dedicated servers that this MCP server started. `capture_screenshot` returns one picture of a window, and `capture_sequence` returns a timed series.
- `wb_layout_preview` shows a `.layout` file over the game view during Play and returns a picture of it.
- `wb_dialogs` lists the open Workbench dialogs with their text and buttons. `wb_dialog_action` presses a button that the dialog policy allows.
- `wb_controls` lists Workbench windows and their controls. It is read-only.
- During Play, `runtime_inspect` reads component fields, `runtime_call` calls allowlisted methods, and `wb_diag_menu` sets diag menu entries. They are off unless `ENFUSION_RUNTIME_CALLS=1`.
- When any Workbench, game client or server on the PC has a dialog open, the reply names that dialog first and gives the next step. Previously, the call timed out and the reply gave no reason.

## Release checks

- `release_audit` gives a read-only report for one addon before a commit or publish. It covers handler files, git state, `.gproj`, metas, `resourceDatabase.rdb`, GUIDs shared with dependencies, leftovers, BOMs, size and the preview image. Each finding has a stable ID, and the report gives a verdict.
- `addon_deps` lists each dependency's version and source, and the references into it. It also reports undeclared, missing, unused or redundant dependencies, cycles and game version drift.
- `addon_git_guard` installs a local pre-commit hook that keeps handler files, folder metas, `resourceDatabase.rdb` and BOM-prefixed scripts out of commits. In strict mode, it can also install an optional commit-msg hook that strips AI tool attribution.
- `world_diff` compares the entities, layers and mission headers of two saved versions of a world, from two folders or two Git revisions.
- `workshop_lookup` finds the local copies of a mod by GUID, with their versions and dependencies.
- `workshop_info` lints the planned Workshop name and the length of the summary and description. It also checks the preview image's format, size and pixels. `ENFUSION_TEXT_STYLE=strict` adds text style checks.
- `wb_launch` adds the handler folder to a git repo's `.git/info/exclude`, and refuses if handler files are already committed.

## Prompts and tool text

- `create-mod` and `modify-mod` ask before shared actions (closing Workbench, starting servers, downloads, deletes) and end with what was not verified. Previously, both told the agent "YOU ARE FULLY AUTONOMOUS" and to never give the user a manual step.
- `server-mod` **(ma)** guides the agent through a server-side mod made with config overrides. This fork rewrote it to the same ask-first rules.
- Tool descriptions state real side effects and known limits.
- An unknown argument or addon name is an error with a hint. Previously, unknown arguments were ignored.
- Replies stop at 20,000 characters and give a `cursor` for the next page.

## Project

- The package has been on npm as `enfusion-mcp-syykont` since 0.16.0. There is no Claude Code plugin.
- CI tests each push and pull request to `syyko/dev` on Linux with Node 22, and every night on Windows and Linux with Node 20 and 22.
- On the 0.17.0 release code, 12,045 tests passed, 0 failed and 74 were skipped (`npx vitest run`).
- The MCP server reports `<version>+<commit>`, and `env_check` shows the build.
