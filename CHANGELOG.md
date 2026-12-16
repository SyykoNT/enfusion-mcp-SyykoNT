# Changelog

What changed for users, newest first. Full release notes are on the [releases page](https://github.com/SyykoNT/enfusion-mcp-SyykoNT/releases). What this fork changed since enfusion-mcp-BK is in [docs/SINCE-BK.md](docs/SINCE-BK.md).

## 0.17.1 (2026-12-16)

No code changes. The npm package gets the new README.

- New README.
- Linux CI runs the Windows-only tests only on Windows, and the tests no longer assume one time zone.

## 0.17.0 (2026-12-15)

### Before you update

- **Node.js 20.12 or newer is required.**
- **Update the handler scripts.** Run `wb_handlers install`, then restart Workbench. `wb_entity_duplicate`, `wb_layout_preview` and other live tools need the new scripts.
- **A linked `.enfusion-mcp` data folder is refused.** If the folder, or a folder in it, is a junction or symbolic link, move it back.
- **Wrong arguments and addon names are errors.** Unknown arguments were ignored before. A name that does not resolve no longer falls back to the default addon.
- **`wb_validate` has no `material` action.** Workbench cannot check a material by name.

### Added

- Read and search files with `pak_extract`, `pak_search_text` and `audio_inspect`.
- Compare two versions of a world with `world_diff`, and edit `.layer` files with a preview in `layer_edit`.
- Compile scripts and get errors by file and line with `script_check`.
- Find and read logs with `log_sessions` and `log_read`.
- Take screenshots with `capture_windows`, `capture_screenshot`, `capture_sequence` and `capture_viewport`.
- List Workbench dialogs with `wb_dialogs`, and press an allowed button with `wb_dialog_action`.
- List Workbench windows and controls with `wb_controls`. `wb_control_action` is registered but refuses every action in this version.
- Check that your Workbench build is a known one with `wb_native_probe`.
- Run a play test with `wb_play_test`, preview a layout during Play with `wb_layout_preview`, and import a texture with `wb_texture_import`.
- Find local copies of a mod with `workshop_lookup`.
- Set `ENFUSION_RUNTIME_CALLS=1` to use `runtime_inspect`, `runtime_call` and `wb_diag_menu` during Play.
- Set `ENFUSION_WORKSHOP_PUBLISH=1` to preview a Workshop update with `workshop_publish`. It uploads nothing.
- Turn on the COALITION tools to use `mission_qa_lint`, `mission_border`, `mission_test_addon` and `coalition_pr_synopsis`.
- Add, remove and set array items with `wb_entity_modify` and `wb_prefabs`, also in nested arrays.

### Changed

- Replies stop at 20,000 characters. Use the `cursor` to get the next page.
- Replies name an open dialog, such as "Missing Addon", and the next step.
- `mod` compile, pack and build, headless `script_check` and `wb_launch` stop early on a missing dependency and name it.
- `wb_save` refuses a world in a protected addon. `wb_close` refuses it too when it would save.
- `wb_close` with `force=true` on a lane copy discards unsaved edits.
- `wb_reload` refuses during Play and when the world has unsaved changes.
- `wb_entity_duplicate` does not replace an entity that has a parent or children.
- `server start` refuses options that it would ignore, and lists them.
- `config_override` refuses to rewrite an override file that has comments, because the comments would be lost.
- `wb_undo_redo` reports by default whether undo and redo are possible.
- Writing tools treat a Workshop download as read only wherever it is.

### Fixed

- `game_duplicate` with `flatten` keeps the values inherited from parent prefabs.
- Array edits with `wb_entity_modify` on a prefab instance no longer change the prefab.
- `wb_prefabs getGuid` and `wb_projects locate` no longer always answer "not found".
- `log_watch` no longer skips lines after a match.
- `mod create`, `script_create` and `gamemode_scaffold` write scripts that compile on the current game version.
- `scenario_create_conflict` writes the starting faction of each base.
- `pak_search_text` names each `.pak` file it could not read.
- Damaged `.pak` files, very large files and slow search patterns no longer block the server.
- New `npx` installs keep the hints for wrong arguments.

## 0.16.0 (2026-11-10)

- Published on npm as `enfusion-mcp-syykont`; run it with `npx -y enfusion-mcp-syykont`.
- Any live call attaches a watcher to the Workbench on the NET API port, however it was started; `ENFUSION_WB_AUTOWATCH=off` restores the 0.15.0 behavior.
- Finished Workbench runs that crashed are copied to the crash logs folder before any Workbench starts and when a watcher attaches.
- After Workbench refuses an open, the state-reading tools refuse until a `.ent` opens, since a state read then crashed Workbench in 3 of 3 recorded runs.
- `.ent` opens refuse a world with unsaved changes; `wb_open_resource` and `wb_projects open` refuse a `.gproj` outright (use `wb_launch gprojPath`).
- Servers and game clients the MCP starts run with `-noThrow` and try to start a process watcher; `server start` waits for the online line (up to 120 s).
- `mission_server` takes one CPU mask per client and `status` filters by `port`; `server config` and `server_config` take `bindAddress`.
- `wb_launch` names the Workbench on the NET API port and refuses a different project there, refuses a GUI start below 4 GB free memory, and refuses two copies of one addon GUID.
- `scenario_create_conflict` writes a header that names the new world and the flags a 1.9 Conflict start needs; the tuning server reads and writes 1.9 vehicle data.
- `game launch` takes a `{GUID}Missions/Name.conf` mission header; `server start` takes `cpuMask`.
- Fixes: `wb_entity_select getSelected`, `wb_execute_action` with no world, false returns from `wb_resources register` and `open`, damaged instance start times.

## 0.15.0 (2026-11-08)

- The watcher answers the "Script Authorization Required" dialog by rule or in `all` mode, and a crashed Workbench's
  log files are copied and its own CrashReporter ended.
- The API index is rebuilt from the Arma Reforger 1.9.0.37 script API docs.
- `wb_prefabs locate` sends the fields the handler expects, refuses the game's data roots and reads the project's
  prefab paths.
- The README and package description say 1.9.

## 0.14.2 (2026-11-02)

- CI runs on Windows and Linux with Node.js 20 and 22, and can be started by hand.
- `mission_git` works on a CRF clone reached through a short path or a link.

## 0.14.1 (2026-11-02)

- A contributing guide for this fork, package metadata and CI that describe it, and BK's leftover working files removed.

## 0.14.0 (2026-11-02)

- The COALITION mission-making tools are off unless `ENFUSION_COALITION_TOOLS` is on.
- The server reports `<version>+<commit>` and `env_check` shows the build.
- `release_audit` git checks fail closed, and one list of AI tool attribution serves `release_audit` and the commit
  hook.
- `ENFUSION_GITHUB_OWNERS` and `ENFUSION_TEXT_STYLE` became settings, and tool text speaks to the user.
- A timed-out call or `wb_launch` wait names the open Workbench dialog.
- `mission_server` starts clients that join (peers), with checks on memory and cores; `scenario_create_conflict`
  builds on the game's own campaign game mode.
