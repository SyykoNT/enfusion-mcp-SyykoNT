# Tool reference

The tools, guided prompts and resource templates, by area. The COALITION mission tools are in [COALITION](COALITION.md).
Stdio and [shared HTTP mode](CONFIGURATION.md#shared-http-mode) without a profiles file can list every eligible tool before [toolset](#toolsets) narrowing.
In HTTP mode a session can have a [profile](CONFIGURATION.md#profiles); in a session without one, `wb_diagnose` shows `Profile: none`.
A profile session can list only tools on the profile tool list, and `ENFUSION_TOOLSET` and `ENFUSION_TOOLS` can narrow that list further (see [Profile sessions](#profile-sessions) and [Safety](SAFETY.md#shared-http-mode)).

A tool with an `action` argument runs its read action when `action` is left out; its description starts with "Default action: <name>.". An argument error is one line after the `MCP error -32602: Input validation error: Invalid arguments for tool <name>:` prefix: the issue messages joined with `; `, a wrong action naming every valid value (`action must be one of: ...`), another argument prefixed with its name (`lines: ...`).
`layer_edit` and `mission_border` have no default action: `action` is required.

## Toolsets

`all` is the default and leaves the eligible tool list unchanged unless `ENFUSION_TOOLS` adjusts it. The `coalition` preset does not turn on `ENFUSION_COALITION_TOOLS`. The tables below show the named lists before session restrictions and adjustments. See [Configuration](CONFIGURATION.md#toolsets) for how the settings apply.

<!-- toolsets:start -->

### `core`

| Tool |
|---|
| `api_search` |
| `asset_search` |
| `component_search` |
| `env_check` |
| `game_browse` |
| `game_read` |
| `log_read` |
| `log_sessions` |
| `log_watch` |
| `mod` |
| `prefab` |
| `project` |
| `resource_resolve` |
| `script_check` |
| `script_create` |
| `script_errors` |
| `wb_cleanup` |
| `wb_close` |
| `wb_connect` |
| `wb_diagnose` |
| `wb_dialog_action` |
| `wb_dialogs` |
| `wb_knowledge` |
| `wb_launch` |
| `wb_open_resource` |
| `wb_play` |
| `wb_reload` |
| `wb_save` |
| `wb_state` |
| `wb_stop` |
| `wb_watch` |
| `wiki_read` |
| `wiki_search` |

### `modding`

| Tool |
|---|
| `addon_deps` |
| `addon_git_guard` |
| `animation_graph` |
| `api_search` |
| `asset_search` |
| `building_setup` |
| `capture_screenshot` |
| `capture_viewport` |
| `component_search` |
| `config_create` |
| `config_override` |
| `economy` |
| `env_check` |
| `game_browse` |
| `game_duplicate` |
| `game_read` |
| `gamemode_scaffold` |
| `layer_edit` |
| `layout_create` |
| `layout_recipe` |
| `log_read` |
| `log_sessions` |
| `log_watch` |
| `menu_create` |
| `mod` |
| `pak_extract` |
| `pak_search_text` |
| `prefab` |
| `project` |
| `release_audit` |
| `resource_resolve` |
| `script_check` |
| `script_create` |
| `script_errors` |
| `wb_cleanup` |
| `wb_clipboard` |
| `wb_close` |
| `wb_component` |
| `wb_connect` |
| `wb_diagnose` |
| `wb_dialog_action` |
| `wb_dialogs` |
| `wb_entity_create` |
| `wb_entity_delete` |
| `wb_entity_duplicate` |
| `wb_entity_inspect` |
| `wb_entity_list` |
| `wb_entity_modify` |
| `wb_entity_select` |
| `wb_execute_action` |
| `wb_handlers` |
| `wb_knowledge` |
| `wb_launch` |
| `wb_layers` |
| `wb_layout_preview` |
| `wb_localization` |
| `wb_open_resource` |
| `wb_play` |
| `wb_prefabs` |
| `wb_projects` |
| `wb_read_props` |
| `wb_reload` |
| `wb_resources` |
| `wb_save` |
| `wb_script_editor` |
| `wb_state` |
| `wb_stop` |
| `wb_texture_import` |
| `wb_undo_redo` |
| `wb_validate` |
| `wb_watch` |
| `wiki_read` |
| `wiki_search` |
| `workshop_info` |

### `missions`

| Tool |
|---|
| `addon_deps` |
| `api_search` |
| `asset_search` |
| `capture_screenshot` |
| `capture_viewport` |
| `component_search` |
| `config_create` |
| `env_check` |
| `game` |
| `game_browse` |
| `game_duplicate` |
| `game_read` |
| `layer_edit` |
| `log_read` |
| `log_sessions` |
| `log_watch` |
| `mission_server` |
| `mod` |
| `pak_search_text` |
| `prefab` |
| `project` |
| `resource_resolve` |
| `scenario_create` |
| `scenario_create_conflict` |
| `script_check` |
| `script_create` |
| `script_errors` |
| `server` |
| `server_config` |
| `wb_cleanup` |
| `wb_close` |
| `wb_component` |
| `wb_connect` |
| `wb_diagnose` |
| `wb_dialog_action` |
| `wb_dialogs` |
| `wb_entity_create` |
| `wb_entity_delete` |
| `wb_entity_duplicate` |
| `wb_entity_inspect` |
| `wb_entity_list` |
| `wb_entity_modify` |
| `wb_entity_select` |
| `wb_knowledge` |
| `wb_launch` |
| `wb_layers` |
| `wb_open_resource` |
| `wb_play` |
| `wb_prefabs` |
| `wb_read_props` |
| `wb_reload` |
| `wb_save` |
| `wb_state` |
| `wb_stop` |
| `wb_terrain` |
| `wb_undo_redo` |
| `wb_watch` |
| `wiki_read` |
| `wiki_search` |

### `coalition`

| Tool |
|---|
| `addon_deps` |
| `api_search` |
| `asset_search` |
| `capture_screenshot` |
| `capture_viewport` |
| `coalition_doctor` |
| `coalition_pr_synopsis` |
| `component_search` |
| `config_create` |
| `env_check` |
| `game` |
| `game_browse` |
| `game_duplicate` |
| `game_read` |
| `gearscript_inspect` |
| `layer_edit` |
| `log_read` |
| `log_sessions` |
| `log_watch` |
| `mission_border` |
| `mission_git` |
| `mission_inspect` |
| `mission_names` |
| `mission_pr_draft` |
| `mission_preflight` |
| `mission_qa_lint` |
| `mission_server` |
| `mission_test_addon` |
| `mission_validate` |
| `mod` |
| `pak_search_text` |
| `prefab` |
| `project` |
| `resource_resolve` |
| `scenario_create` |
| `scenario_create_conflict` |
| `script_check` |
| `script_create` |
| `script_errors` |
| `server` |
| `server_config` |
| `server_params` |
| `wb_cleanup` |
| `wb_close` |
| `wb_component` |
| `wb_connect` |
| `wb_diagnose` |
| `wb_dialog_action` |
| `wb_dialogs` |
| `wb_entity_create` |
| `wb_entity_delete` |
| `wb_entity_duplicate` |
| `wb_entity_inspect` |
| `wb_entity_list` |
| `wb_entity_modify` |
| `wb_entity_select` |
| `wb_knowledge` |
| `wb_launch` |
| `wb_layers` |
| `wb_open_resource` |
| `wb_play` |
| `wb_prefabs` |
| `wb_read_props` |
| `wb_reload` |
| `wb_save` |
| `wb_state` |
| `wb_stop` |
| `wb_terrain` |
| `wb_undo_redo` |
| `wb_watch` |
| `wiki_read` |
| `wiki_search` |

<!-- toolsets:end -->

`mission_border` actions: `check` reports the geometry rules; `fix` returns proposed points without writing them; `render` returns a labelled SVG preview; `draw` opens a local frame-only draft session and returns its private page URL and token. None verifies the in-game shading. See [Coalition game borders](COALITION.md#check-fix-or-preview-the-game-border).

## Knowledge

Offline: no Workbench needed.

| Tool | Purpose |
|---|---|
| `api_search` | Classes, methods and enums of the 1.9 script API, with inherited methods |
| `component_search` | Script components by category or event handler |
| `wiki_search` / `wiki_read` | Bundled Bohemia wiki pages and tutorials; `wiki_read` takes a title or the page URL and returns long pages in parts |
| `wb_knowledge` | Bundled modding knowledge base; long topics continue with `title` and `offset` |
| `asset_search` | Game assets by name, with `{GUID}path`; `ext` reaches any file type, `stack` and `addons` search an addon's layers, and a GUID or a resource path query shows which layers hold it |
| `pak_search_text` | Literal or regex text search (up to 10 queries) over `.c .et .conf .ct .layout` in every layer of an addon stack (`stack`: addon folder, `.gproj` or `vanilla`) or of every installed Workshop addon (`scope: "installed"`); `addon path:line: text` hits with counts per addon, `context`, `pathFilter`, `addons` and paging; other `ext` values are read on that call only. Matching stops at 10 s with `partial: true`; the first call on a stack builds the text store (about 26 s for a 150-layer stack) and past 40 s answers with the ready layers; read-only |
| `game_browse` / `game_read` | Browse and read game files, including inside `.pak` archives; `game_read` pages long files, shows the GUID, with `addon` reads one Workshop mod or project, and with `reads` (1 to 8 items of `path`, `offset`, `limit`, `addon`, instead of `path`) answers each item as its own content block in order; one item's error does not fail the others (the reply is an error only when every item failed) |
| `pak_extract` | Saves one file from the base game (loose or in a `.pak`), or with `addon` from one addon's own files, with its bytes unchanged (any type). Replies with the saved path, size, SHA-256, source and the GUID when known. Default destination `<MCP data folder>/scratch/extract/<addon ID or game>/<path>`; `outPath` is the file to create, relative to that folder or absolute inside it or inside one of your own loose addons. Never overwrites; see [Safety](SAFETY.md) |
| `resource_resolve` | Effective prefab or config values across an addon's dependency stack, with the source of each value; also `providers`, `diff` and `stack` |
| `audio_inspect` | Offline audio read: `summary` (default), `events`, `nodes`, `node`, `graph`, `samples`, `variables`, `mixer`, `signal`, `references`, `validate`, `find`, `prefab`, `compare`. Use `path` with `/` separators or a resource GUID; `node` takes a body id and `find` takes an exact `event` instead of a path. Omit the addon for vanilla only, or pass `modName` or an addon `projectPath` under a configured project or addons root. Loose files win over Workshop paks, then vanilla. A path paired with a disagreeing GUID is read by path and flagged. `validate` reports `clean`, `errors` or `incomplete`. Stdio only: audio opens check existing links against the layer root, but this is not a disclosure boundary for stack metadata or links swapped during the call. No writes or Workbench calls. |

Audio read details:
- `events` with `detail: "full"` follows upstream `ins` and `conns` links. It reports bank volume in dB, sample counts and the first three sample references, effective amplitude `outerRange` and its source, signal files, and selector configs. These are static file facts, not predictions about playback.
- `prefab` takes an `.et` in `path`. It reports sound components and their ordered `Filenames`, with `+` entries appended after inherited entries. The first project defining an event wins. An unreadable ancestor suppresses all winners; an unreadable earlier project suppresses the winner for any event it could define.
- `compare` uses `path` and `other` for the two `.acp` files. It reports added, removed and changed events by name, banks by body id, and samples by bank id and list position. Differences in an `incomplete` result are partial.

Text read from paks for search is stored once per packed addon under `%USERPROFILE%\.enfusion-mcp\pak-text` and shared by every MCP process on the PC; project folders are read fresh each time (see [Safety](SAFETY.md)).

## Files and generators

Offline. Every tool here writes only into an addon named with `modName` or `projectPath` (see [Safety](SAFETY.md)).

| Tool | Purpose |
|---|---|
| `project` | Browse, read and write files in a Workbench project; `write` writes only into the addon that holds the file |
| `script_create` | Enforce Script files from templates |
| `prefab` | Create a prefab, or inspect a prefab's inheritance chain |
| `config_create` | Faction, mission header, entity catalog and editor placeable configs |
| `layer_edit` | Read or edit offline Enfusion .layer files without reformatting untouched bytes. Edits preview a diff and SHA-256 for each input. Apply requires those hashes and refuses a loaded addon or an unknown Workbench inventory. Replacements are atomic per file, not across files. |
| `layout_create` / `layout_recipe` | UI layouts, from scratch or from recipes taken from game HUDs |
| `menu_create` | A custom menu: script class, layout and menu preset entry |
| `gamemode_scaffold` | A modded `SCR_GameModeCampaign` composed from feature recipes |
| `scenario_create_conflict` | A Conflict scenario: mission header (its World names the new world, and it gets its own `.meta`), world stub and layer files, into the addon named by `modName` or `projectPath` |
| `animation_graph` | Author, inspect and set up vehicle animation graphs; `author` and `setup` write only with `modName` or `projectPath` |
| `building_setup` | Destructible building prefabs from a Blender export manifest |
| `game_duplicate` | Copy a game prefab or config into an addon, inherited components included |
| `config_override` | Override any game config or prefab: `inspect`, `set`, `list` |
| `economy` | XP rewards, rank thresholds, arsenal and loadout costs: `inspect`, `set` |

## Build and test

| Tool | Purpose |
|---|---|
| `mission_test_addon` | Create a new test-only Coalition addon containing self-check, probe and synthetic-load hooks. Requires `name` and an absolute existing `parentDir`. Accepts an optional `missionClass` for a stub override. Returns the new paths, addon ID and GUID, and mount arguments. Does not start a process or edit the mission |
| `mod` | `create`, `validate`, `compile`, `pack`, `build`. The last three run the stock Workbench exe headless and take no NET API port. If a recognised Workbench is open, they refuse unless you pass `force=true`. Lanes W2 to W9 refuse every `mod` action like other acting tools. |
| `server` | Dedicated server: `install`, `update`, `config`, `validate`, `start`, `stop`, `status`, `logs`, `scenarios`. `start` waits for the online line (up to 120 s) and takes `cpuMask`; `start` looks for a junction or symbolic link at the server profile folder and every folder above it before it makes the folder, writes the default `server.json` or starts anything, and refuses with the link named; the launch record write refuses when there is a link at the record path or at a folder above it, or a folder at the record path (the reply heading is "Server not recorded" and names the path; the call does not end the server it has just started: the reply gives its PID. A confirmed process with no launch record must be ended by hand; an unconfirmed PID is only reported, with a note to check that the process at that PID is the one you started before ending it by hand; none of these sends an end. A cpuMask that cannot be applied ends nothing either: the record is kept, so `server stop` can be asked to end the server); `config` takes an optional `bindAddress` and makes no link look; `game stop`, `server stop` and `mission_server stop` never end a process started by an earlier MCP session; they name each one with its PID, to be ended by hand. |
| `server_config` | Generate a `server.json`; optional `bindAddress` (IPv4, default `0.0.0.0`, `127.0.0.1` for this PC only) |
| `game` | Game client: `launch` (addons, connect, a world `.ent` or a `{GUID}Missions/Name.conf` mission header), `stop`, `status`, `logs`, only for clients this server started; each launch gets its own new MCP-owned profile folder (five earlier ones are kept) unless `userProfile` is set, and is refused when a junction or symbolic link is found at `game` under the client profiles folder or at any folder above it (looked for before anything is made, and at `game` again before the new folder is made); the new folder is made before any old one is removed, and a folder already at that name refuses the launch with nothing removed; a launch with `userProfile` walks the client profiles folder and every folder above it for links before the spawn, the same way; the launch record write refuses when there is a link at the record path or at a folder above it, or a folder at the record path (the reply heading is "Game not recorded" and names the path; the call does not end the client it has just started: the reply gives its PID. A confirmed process with no launch record must be ended by hand; an unconfirmed PID is only reported, with a note to check that the process at that PID is the one you started before ending it by hand; none of these sends an end. A client that fails the BattlEye check (a module found, or the module list unreadable) is not ended by the call either, under "Game launch failed": the reply gives its PID and keeps the record, says to end a confirmed process with `game stop` or that it could not be confirmed, and `game stop` can be asked to end it), and `stop` leaves a record that is incomplete, this MCP's own included, alone and names it; refuses to launch while BattlEye runs, and a launch whose checks passed reports `BattlEye: off` (or `BattlEye: not checked` when no started process was listed or off Windows); `game stop`, `server stop` and `mission_server stop` never end a process started by an earlier MCP session; they name each one with its PID, to be ended by hand. |
| `env_check` | Check the setup, read game and server versions from their exe files, and show the crash logs folder in use. With build report settings, show the build last recorded on disk per lane, flag releases behind the local integration ref, and list tool differences. This does not check what other sessions loaded or fetch the ref. |
| `script_errors` | Script runtime errors from Workbench, game client or dedicated server logs, grouped with counts, first and last time and the addon that owns the top frame. Workbench history lists only proven runs of this lane, port and profile. Compile errors stay with `mod compile` |
| `log_watch` | Wait for patterns in a server, client or Workbench log (`wait`), or scan one (`scan`); read-only, returns a cursor to resume from. A Workbench watch stays with its selected file across restarts. A wait ends with status `popup` when the process that writes the log shows a dialog |
| `log_sessions` | List the log sources (Workbench, game, servers, Dedicated Server Tool profiles, `ENFUSION_LOG_ROOTS`) with each one's newest `logs_*` session folders, start times and `.log` file sizes; a missing source is listed as missing; read-only |
| `log_read` | Page one log (`path`, or `source` plus `session`), by default from the last script reload, 200 lines a page (`limit` up to 1000), with `level` and `regex` filters run in a worker stopped at 10 s (`partial: true` with a cursor then); lines over 2,000 chars are cut; read-only. For this session's Workbench console, pass `source: "workbench"`. Shared-root start-time matches are best effort; a lane logs folder gives a proven log |

With a Workbench lane `logsDir`, `log_sessions` lists direct dated folders in that root. In stdio, `log_read` can select a named Workbench session, use the literal lane root as `source`, or take the root, a session folder or a `.log` file directly in a session as `path`. `log_watch` supports those same paths with `source: "path"`; a wait does not switch files after it selects one. The lane paths must be plain and there is no nested `logs` or shared-root fallback. `script_errors` still accepts a deliberate stdio `logPath` override. Automatic Workbench reads, watches, script error history and mission PR drafts use the existing run evidence instead. A clean shared-root best-effort log does not prove a PR draft was tested.
| `mission_server` | Run a mission world from an unpacked addon on a local dedicated server without Workbench (it does not use Workbench's Dedicated Server Tool, and a pass here is not a pass there), with optional game clients that join it: `start`, `join`, `status` and `stop` (only its own processes). Each client needs at least 4 GB of free memory, `serverCpuMask` and `clientCpuMask` (one mask for all clients, or one per client as a comma-separated list; `join` takes its own) keep the server and the clients on separate cores, `status` with `port` lists only that port, if not all peers join in time, `start` ends nothing and names the peers it started that still run (a client the server drops as a duplicate player identity is named and left running too), and `join` refuses while an earlier client is hung or not counted by the server; `start` and `join` refuse while BattlEye runs, and a `start` or `join` whose checks passed reports `BattlEye: off` (or `BattlEye: not checked` when no started process was listed or off Windows; a `start` leaves the line out when the peers that were not dropped as a duplicate player identity did not all join in time, or when every peer was dropped; a `start` with a dropped peer and all others joined keeps the line); `start` links dependencies that no listed folder holds from the Workshop caches into the run's own folder (it refuses when one is found nowhere) and starts a server that exits during preload with no error line once more; `start` and `join` look for a junction or symbolic link at the profile folder they are about to make and every folder above it, and a link refuses that server or client, with the link named (the walk runs before that folder is made and before that process starts; in `start`, a peer folder is walked before that peer starts, with the server and any earlier peers already running); the launch record write refuses when there is a link at the record path or at a folder above it, or a folder at the record path (the reply heading is "Server not recorded", or the peer line "not recorded", and names the path; the call does not end the process it has just started: the reply gives its PID. A confirmed process with no launch record must be ended by hand; an unconfirmed PID is only reported, with a note to check that the process at that PID is the one you started before ending it by hand; none of these sends an end); a peer that fails to start makes `start` end nothing: the reply names the peers it started earlier in that call that still run, and says that `mission_server stop` can be asked to end them (see [Known limitations](KNOWN-ISSUES.md#known-limitations)). When a `mission_server` cpuMask or BattlEye check fails after launch, the call ends nothing: the reply names the check and each process left running and, when one is listed, says that `mission_server stop` can be asked to end them. `game stop`, `server stop` and `mission_server stop` never end a process started by an earlier MCP session; they name each one with its PID, to be ended by hand. |

Script errors and dialogs in the servers and game clients the MCP starts (`server`, `mission_server`, `game`):
- Every tool that starts, controls, waits for or reports on Workbench, a game client or a server puts an open dialog of any such process on this PC first in its reply, in its own text block: program, PID, whether this MCP started it, text, buttons, how long it is open and the next step. A popup that the watcher is about to answer is left out. The look adds at most 0.5 s when none of these programs runs and 1.5 s when one does; see [SAFETY.md](SAFETY.md).
- Every server and game client it starts (`server start`, `mission_server` `start` and `join`, `game launch`) runs with `-noThrow`, which Bohemia documents as disabling error dialogs (see [Known issues](KNOWN-ISSUES.md#known-issues) for what was checked).
- Script error report: the `server` start and status replies, the `mission_server` start, join and status replies (for the server and each client) and the `game` status reply (for each client the MCP started) show, when the run logged any, how many script exceptions it logged with the first one in full (reason, class, function and stack), and the start of the run's `crash.log` when it has one.
- Launch records: an existing entry at the random temporary folder name refuses the write and is not followed. The call does not end a server or client whose record cannot be written (`game launch`, `server start`, and the server or clients of `mission_server`): the reply gives its PID, and a process confirmed as the one this call started is said to need ending by hand. For an unconfirmed PID the reply says to check that the process at that PID is the one you started before ending it by hand. None of these sends an end. A process counts as confirmed only when one fresh read at that PID gives the same PID, exactly the creation time read right after the spawn, and the recorded exe as the first token of its command line; a creation time that could not be read confirms nothing.
- Launch record: normal `game launch`, `server start`, and `mission_server start` and `join` replies report each applicable recorded PID and exact OS creation time, or say that exact identity is unavailable. This is launch history, not a liveness or readiness check. There is no background game or server watcher and no automatic crash copy from it. Use status and the original run logs for diagnostics, and the matching tool's `stop` action for a manual stop. The Workbench watcher is separate and unchanged.

## Release

Read-only checks before a commit, test pack or Workshop publish, plus one hook installer.

| Tool | Purpose |
|---|---|
| `release_audit` | Read-only release report for one addon before a commit, test pack or publish: handler files, git state, `.gproj`, meta and `resourceDatabase.rdb` registration, GUIDs shared with dependencies (a warning at another path, info when it overrides the same path), mission config images without a source, leftovers, BOM, size, preview image. `ENFUSION_TEXT_STYLE=strict` adds G4/G5 (commit-msg hook and attribution) and T2 (public text style). Stable finding IDs (U1 marks an unreadable file or a check that failed) and a verdict (blocked, warnings, clean) |
| `addon_deps` | Read-only dependency check before publishing: each dependency's version and source, references into it, and findings such as undeclared, missing, unused or redundant dependencies, cycles and game version drift; plus the load order. On a lane with `logsDir`, D8 takes the Tools version from the newest dated session containing a `console.log` entry. If that console is unsafe or supplies no readable version, the version is unknown. Without `logsDir`, it uses the legacy shared root |
| `world_diff` | Compare saved entities, layers and mission headers with `a` and `b`, or with `repo`, `path`, `from` and optional `to`. Use `mergeBase: true` with two revisions to compare a branch against its base. `summary` counts entities on one side; `refs` is unavailable. Included in `all` for sessions without a profile. |
| `addon_git_guard` | Local git commit guard for addon repos: `status`, `check` (both read-only) and `install`. Installs pre-commit by default to block handler files, their folder `.meta`, `resourceDatabase.rdb` and Enforce scripts with a UTF-8 BOM. With `ENFUSION_TEXT_STYLE=strict`, the default install also includes the commit-msg attribution stripper. Without strict mode, an explicit commit-msg request is skipped; a commit-msg-only request is refused with no writes |
| `workshop_info` | Workshop metadata from an addon's `.gproj` |
| `workshop_lookup` | Offline lookup by `guid` (16 hex digits, either case). Scans direct addon folders under the configured Workshop cache, each `ENFUSION_ADDONS_DIR` entry and the packed root. Does not scan the project path separately, the base game, the Workbench cache link, `server-downloads`, generations or rollback copies. Uses GUIDs from `ServerData.json` and `.gproj`, not folder names. Lists every matching copy, with installed version, cached metadata date, declared size from installed-revision manifests when available, and local copies of declared dependencies. Skipped paths make the scan incomplete; a clean miss applies only to the named roots. Does not check loaded processes or Workshop latest, and does not download or write. |
| `workshop_publish` | Offline preview of unverified Workshop update arguments and the `.gproj` GUID-derived page link |
| `mission_preflight` | Compares the task with its mission integration branch and release. Reads only the named Workbench run and counts known noise separately. A clean best-effort shared-root log is `not run`. Reloads scripts once only on a live owned run of this checkout |

Unsetting `ENFUSION_TEXT_STYLE` does not disable Git's own execution of a commit-msg hook already installed on disk. To stop a previously installed stripper, use `addon_git_guard status` to identify it and `git rev-parse --git-path hooks/commit-msg` in the addon repo to locate it. After verifying it is the stripper you mean to disable, rename it to an unused backup name in that directory. Leave unrelated hooks and pre-commit in place.

## Workbench session

On a lane other than `W1` (`W2` to `W9`) `wb_launch` with current handlers and the tools marked `lifted: net only` under [Profile sessions](#profile-sessions) act on this lane's own Workbench only: reload, play, stop, world opens, entity, layer and other edits made over the NET API, each call held to the one run it started with (see [Safety notes](SAFETY.md)). `runtime_inspect` and `runtime_call` use their own verified connection and run-specific token. `wb_entity_modify` array writes also refuse on these lanes. File-writing actions are unavailable: `wb_save`, `wb_execute_action`, `game_duplicate`, `wb_entity_duplicate`, `wb_prefabs` `createTemplate`, `createChild`, `setValue`, `addArrayItem`, `removeArrayItem`, `setArray` and `save`, `wb_resources` `register`, `rebuild` and `createWorld`, `wb_texture_import`, and the tuning server's write refuse, with nothing sent or written. Every `acting` and unclassified tool refuses there too, every action of it included, as do `wb_handlers` install and remove and `.gproj` opens, and the automatic watcher with its recovery and dialog presses stays off. The rule for `W1`, and for no lane, is unchanged.

On lane copies, pinned NET API requests require an exact run started and verified by `wb_launch` in this session. A run that was already up, even with a launch record, is not adopted. If Workbench is still running, save and close it from its UI or the session that owns it, then use `wb_launch` here. A confirmed replacement stays refused until a new launch succeeds. Start a fresh tool invocation after that launch. Runtime tokens are still limited to one run per runtime session.

Each pinned request starts a run holder and a socket helper. Across 20 matched entity-create tool calls on a lane copy, the added time per tool call was 1.064 seconds at the median and 2.117 seconds at most. Each call made two pinned requests. Standalone reads that do not take a pin and launch pings do not start these socket helpers.

On the tested hidden-desktop setup, `wb_undo_redo status` returned `unknown` for both values with the reason `the window list is unavailable`. It did not reach the world state check, and the toolbar read remains unverified on that setup.

With `logsDir` set on a lane, `wb_launch` records the fresh folder Workbench uses for that run. It refuses to reuse an existing folder.
Through Workbench's NET API. Only `wb_launch` starts Workbench. Workbench checks (`env_check`, `wb_close`, `wb_watch`,
the automatic watch, the timeout dialog report, `wb_launch`'s and the `mod` compile, pack and build refusals, `wb_diagnose`'s
loaded-addon lines, `game_duplicate`'s registration and `script_create`'s rebuild note) recognise the stock exe and, with a lane set,
every exe in the lanes file.

| Tool | Purpose |
|---|---|
| `capture_windows` | No inputs. Lists the visible top-level windows (dialogs included) of every Workbench this server owns and of every game client, `mission_server` peer and dedicated server it started or that an ended MCP left: `id` (`<pid>:<window>`), pid, kind, why (`own` or `ended-owner`), class, title (control characters removed, 200 characters at most) and `dialog: true`. No other window is listed. A process whose windows cannot be read gets its own line. With nothing owned it says so and counts the running processes it skipped. Writes nothing. Windows only |
| `capture_screenshot` | Inputs: `windowId` from `capture_windows`, `maxDimension` (320 to 3840, default 1600). Returns the window as a PNG image with the saved path, pid, kind, title, captured and returned size, `blank: yes (#RRGGBB)` or `blank: no`, and whether the foreground window changed during the call. Method: `PrintWindow` with full-content rendering; never upscaled, made smaller if the image would not fit in a reply. Refused for a process this server did not start, a window that is gone or minimized, a window over 16,000,000 pixels and a process that changed during the capture. Windows only |
| `capture_sequence` | Inputs: `windowId` from `capture_windows`, `count` (2 to 16, default 8), `intervalMs` (100 to 4000, default 500, from one frame's start to the next), `frames` (default false), `maxDimension` (320 to 3840, default 1600, longest side of the sheet or of each frame, never upscaled). Returns one contact sheet PNG (frames tiled, each labelled with its number and time since the first, `late` when it started 1 ms or more after its time) or, with `frames: true`, one image per frame, then the saved path or paths, pid, kind, title, count, interval, sizes, the foreground line and one line per frame with time, wall time, size and `blank`. A frame never starts before its time, and its reported time is a later whole ms than the one before. The process check and the reducing of each frame take time, so short intervals can give late frames. Each frame is reduced to its reply size and encoded again as it arrives, also at natural size, so extra data chunks in the captured PNG are never returned or saved. To fit the reply, the sheet is laid out smaller in steps, down to the 320 px one, and with `frames: true` every frame shrinks in steps of 0.75 of its own size. Refused as `capture_screenshot` is; any frame that cannot be captured or decoded, a process that changed, more than 64 MB of captured PNGs or a sequence over 120 s (checked before and after each capture) discards every frame and writes nothing. If saving one of several frames fails, the files already written stay and the refusal names them. Windows only |
| `capture_viewport` | Input: `maxDimension` (320 to 3840, default 1600), nothing else. Screenshot of the World Editor viewport, **during Play only**, taken by the engine: `System.MakeScreenshot` through the `EMCP_WB_Screenshot` handler. Returns a PNG image with the saved path, the produced format (PNG or BMP) and file name, captured and returned size, the method, `blank: yes (#RRGGBB)` or `blank: no` and the time from call to file. The engine writes into `captures/viewport-staging` under a random 128-bit name; the tool saves an exclusive copy as `captures/viewport-<UTC time>-<8 hex>.png` or `.bmp` (the saved path in the reply) and removes the staging file, which stays, and the reply says so, if the copy fails. The engine call itself cannot create-new: the proof is that the file was absent at the check and created after the call started (50 ms tolerance), under a random name in the MCP staging folder. It does not stand against a local process that can write into the MCP data folder. A new file over 67,174,400 bytes is refused unread. Refused for a Workbench on this port that neither this server nor an ended MCP started, or when none is running, in edit mode, when a file already has the requested name, when all numbered published names are taken, and when no new file appears within 10 s. Never upscaled, made smaller if the image would not fit in a reply. Does not switch mode, change focus or send input. Each capture raises two Script Authorization dialogs (the existence check and the screenshot), answered by the watcher under `ENFUSION_SCRIPT_AUTH`; its loop limit allows about three captures a minute. The engine writes `<staging name>.png`. The handler call is refused after 45 s without an answer |
| `wb_layout_preview` | Inputs: `action` (`show` or `clear`), `maxDimension` (320 to 3840, default 1600); for `show` also `path` (a registered `.layout`: `{GUID}path.layout`, an addon-relative `path.layout` or a bare `{GUID}`), `replace` (default true: the new layout is created first and this tool's earlier layouts are removed only after it was created; false stacks up to 16) and `stack` (as `resource_resolve`: default `ENFUSION_DEFAULT_MOD`, else vanilla). **During Play only**, on a Workbench this server started: `show` creates the layout over the game view through the `EMCP_WB_LayoutOverlay` handler and returns a PNG of the whole World Editor window (PrintWindow of the visible `Qt683QWindowIcon` window titled `World Editor -...`, uncropped), with the saved path, `shown`, `tracked` and `removed` counts and the script errors the layout printed while it loaded (`none`, up to 10 groups, or `not checked (<reason>)`, which never blocks the show). `clear` removes only the layouts this tool showed and replies `cleared` and `tracked`. A widget is dropped when Play ends. Refused before Workbench is called for a path that is not a registered `.layout` of the stack, a `{GUID}` that is not the file's GUID and `path`, `replace` or `stack` with `clear`; refused in edit mode, before the Play world exists (`not ready`) and when `CreateWidgets` returns no widget. On a world with a game mode a picture taken while the switch to game mode is still running (or blocked by a dialog) shows the loading view: call `show` again once it is done. If the picture is refused after a show, the layout stays shown and `clear` removes it. It never starts or stops Play, changes focus or sends input. This tool is unavailable on non-stock lanes because it acts on Workbench. The handler is new: Workbench registers handlers only at start, so a running Workbench answers that the handlers are not loaded until `wb_launch` has started it again |
| `wb_launch` | Install the handler scripts into an addon (replacing missing or stale ones; on lanes W2 to W9 it writes nothing and starts only a project whose handlers are already current), start the stock Workbench exe with no lane or on W1 (on W2 to W9, start only the exe named for that lane in `ENFUSION_LANES_FILE`) and try to start a watcher for it (no watcher on lanes W2 to W9); only a Workbench of this lane makes it busy; starts are at least 2 s apart under one start lock; refuses when another running Workbench has the addon folder open or its project cannot be read, or a write would go through a link; ready only once the port is owned by the Workbench it started; names the Workbench that already answers the NET API port and refuses a different project (on lanes W2 to W9 it shares only the lane's owned one and refuses anything else on the port); refuses below 4 GB of free memory; tries to record the PID and exact start time of what it starts, so ownership can survive an MCP restart (without a record the tools that act on a Workbench refuse it; see [Safety notes](SAFETY.md)); first checks the NET API setting; refuses and names a live process other than a CrashReporter that listens on the port (IPv4 or IPv6); ends a CrashReporter left by its own dead Workbench only when a watcher saw it while that Workbench ran, and only after a complete crash logs copy (any other is left and named), with 10 s from the first end request for the end requests, its exit and the free port together; when the port never answers it names the cause (`exited`, `handler compile error`, `NET API off` or `still loading`) with the last log lines; `waitSeconds` (10 to 600) sets the wait |
| `wb_connect` / `wb_diagnose` | Test the connection or run a full diagnostic without launching Workbench. Both check for missing or differing handler scripts in addons this session's Workbench loaded, or say they could not check; neither writes handler files. On W1 or with no lane, a hand-started stock Workbench on this session's port counts for diagnostics if its identity is readable and it has no conflicting launch record. `wb_diagnose` also shows the lane, where the NET API port came from and watch records for this session's Workbench. Use [`wb_watch status`](#watcher-records) for machine-wide watcher history |
| `wb_watch` | Watchdog for Workbench: `status`, `start` (attach to a running Workbench now, or replace the automatic watcher; `authorizeScripts` picks which Workbench gets automatic Script Authorization answers), `stop` (that Workbench run is not watched again automatically), and `answer` (Yes or No on an open Script Authorization dialog, with the reason). A watcher only reports, and `answer` presses nothing, unless a `wb_launch` record names that very run, no other lane and this session's profile (or none), written by this MCP session or one that has ended |
| `wb_dialogs` | List the dialogs open in the lane's Workbench and its CrashReporter (read only): id, window class, title, modal flag, text (at most 2,000 characters), the body hash, the body nodes by type and name (at most 50, each name cut at 100 characters; the hash covers all, with their depth), the state of every check box (the root element's too), a match line (each control an entry allows, or why none is) and each button with its enabled state and a verdict (`allowed`, `denied`). Ids last 2 minutes or until the next list. A Workbench this MCP did not start is listed as `foreign`, with no ids and every verdict `denied`; with nothing on the lane's port it names the port; it answers `unavailable` with the reason after 8 s. The verdict comes from the dialog policy (see `wb_dialog_action`). A CrashReporter is listed with ids only when its parent is this Workbench and it started at or after it; otherwise it is read like a foreign process. Titles are cut at 300 characters and button names at 100 |
| `wb_dialog_action` | Press one button of a dialog listed by `wb_dialogs`, or its title bar Close button (`close: true`; the recorded register prompt has no title bar Close, so `close: true` is refused there), with UI Automation Invoke, only when the dialog policy allows that control and a second read still shows the same window of the same process. The reply says `pressed`, `still open`, `unknown`, `unconfirmed (it may have run)` (never retried within the call; calling again runs every check again) or `failed` (nothing was pressed). Built in: the three answers of the register resource prompt for an `.fbx` path (`Cancel` whatever the file; `as Model` and `as Animation` only for an existing file inside a write root); everything else needs an exact entry of the policy file ([SAFETY.md](SAFETY.md), [CONFIGURATION.md](CONFIGURATION.md)) |
| `wb_controls` | List the windows of the lane's Workbench (selector, class, title, root control type, whether it is an Editor window) or, with `window`, one window's controls, 100 a page: path, type, enabled, check box state and a verdict per action under the policy file's `controls` entries. Read only; acting on controls is turned off in this version. No Editor window pair is recorded in this version, so every verdict on an owned Workbench is `denied`. A Workbench this MCP did not start is listed only when its process image is this lane's Workbench exe, with no ids and every verdict `denied` ([SAFETY.md](SAFETY.md#workbench-controls), [CONFIGURATION.md](CONFIGURATION.md#control-entries)). |
| `wb_control_action` | Acting on Workbench controls is turned off in this version: it refuses every action, looks nothing up and reads nothing. |
| `wb_native_probe` | Read-only native check of the lane's owned Workbench, no arguments. Matches the exe that Workbench was started from (SHA-256 and file version, taken by `wb_launch`) to a profile shipped in `data/native`, reads one known value from its memory and compares it. Only the exact value is a success: `matched <version> (sha256 <first 8>...), attached read-only, <name> at RVA 0x...: expected value read`. Refuses, with the reason: a Workbench this server does not own, none running, one started without launch evidence (restart it with `wb_launch`), a build with no profile (lane copies included), BattlEye running or not checkable, and a header or process that differs. Windows only; writes nothing to any process, and starts the helper from stdin without saving a script file (see [Safety notes](SAFETY.md#native-probe)) |
| `wb_state` | Mode, entity counts, selection, terrain bounds. After Workbench refuses an open, this and the other state-reading tools refuse until a `.ent` opens or Workbench restarts, since a state read then could crash Workbench |
| `wb_close` | On W2 to W9, stdio requires `save=false`. Close only this MCP's owned Workbench, after read-only checks show no world or the same clean world before the exit and any forced kill; with `force=true` the same world may have unsaved edits, which are discarded. On W1 and with no lane, close only a Workbench started by `wb_launch` and still owned. In stdio on W1 and with no lane: by default, confirm a save to the world or its layers, a clean world, or no world; check the world again before exiting. Without that evidence the run stays open. `save=false` discards edits. `force=true` tries the save first unless disabled, permits discarding edits, and can end the owned run through its process handle if the exit cannot be sent or the process stays running. Profiles never save and refuse close on W2 to W9; see [Profile sessions](#profile-sessions). Every request uses a verified connection. No window messages. A close waits after Play. |
| `wb_cleanup` | Remove the handler scripts from an addon |
| `wb_handlers` | `install`, `remove` and `status` of the server's own `EMCP_*` handler scripts in one addon; the only tool that writes them into a protected addon, such as a framework clone you share with others. On lane copies (W2 to W9) the handlers are installed and updated from W1 in this build: `install` and `remove` are refused there |
| `wb_play` / `wb_stop` | Enter and leave play mode; `wb_play` refuses a world without a writable file (inside a `.pak`, or in the game, Tools or Workshop folders) and says to play a sub-scene of it in your own test addon. A world with unsaved changes plays without a prompt; a layer made with `wb_layers` and not saved yet is dropped, and the reply says so. `wb_play` with `reload: true` first reloads the scripts as `wb_reload` does, writing the same `(E): Failed to call not existing Net API function` marker line. It plays only after `Reload started after this request: finished`; any other outcome is returned with `Play was not started.` Right before every Play it reads the mode and the world again, and with `reload: true` also the Workbench process (separate calls, not one atomic check). To prevent a shared log, start Workbenches at least 1 s apart. If another running Workbench started in the same second as the log folder or the second before, the reply is `Not confirmed` because the log may be shared, even if their logs differ. A Workbench that already exited cannot be seen. Before every Play, `wb_play` also warns, without stopping Play, when a `.c` file under `Scripts` of the Workbench's `-gproj` addon changed after the last script compile in `console.log`. Without `reload: true` it sends one marker line of its own for this. The reply lists up to 10 files (`and N more`) and `Play runs the scripts compiled at <local time>`, says `the last script compile failed`, or says `Script freshness not checked: <reason>`: no logs folder, an unknown or changed Workbench process, no usable marker answer, the marker not found in one log, a shared or damaged log, a reload running, no compile or an unknown last compile in the log, log times that do not match the clock (or a different UTC offset), no `-gproj`, no `Scripts` folder, a linked `Scripts` folder, scripts that cannot be read, or a `Scripts` folder that changed during the check. Links found when listing `Scripts` are named and skipped; scripts of dependencies are not checked. Limits: a clock shift that leaves no visible step in the log is not detected, and a Workbench that shared the log (started in the same second) and exited before the request can make the check compare against its compile. |
| `runtime_inspect` | Off unless `ENFUSION_RUNTIME_CALLS=1`. Input: `entityName`. Reads the `int`, `float`, `bool`, `string` and `vector` fields of the components of that entity, **during Play only**, on a local Workbench this server (or an ended MCP) started. The reply is untrusted game data; see [Safety](SAFETY.md) and the [Runtime handler protocol](RUNTIME-PROTOCOL.md) |
| `runtime_call` | Off unless `ENFUSION_RUNTIME_CALLS=1`. Inputs: `entityName`, `componentClass`, `method`, `args` (at most 9 of `{type, value}`). Calls one method listed in the `ENFUSION_RUNTIME_ALLOWLIST` file (see [Configuration](CONFIGURATION.md#runtime-calls)), **during Play only**, on a local Workbench this server (or an ended MCP) started. The reply names a receipt id that marks the begin and end lines in `console.log`. Never retried: after a timeout or a dropped connection the outcome is unknown. The reply is untrusted game data |
| `wb_diag_menu` | Read or set a listed diag entry during Play, or toggle a plain entry. Pass `action`, `enumType`, `name` and, for `set`, a text `value`: int32 for plain entries, decimal for ranges. The optional `range` boolean checks the kind on the vanilla list. Requires `ENFUSION_RUNTIME_CALLS=1` and an owned local Workbench. Values persist until changed or Workbench closes. See [Safety](SAFETY.md) |
| `wb_play_test` | Run one Play test on a local Workbench this MCP owns. Checks edit mode, a writable world and no open dialog, optionally reloads as `wb_play` does, plays, then watches this Workbench's `console.log` from the Play request. Inputs: `waitS` (3 to 600, default 30), optional case-insensitive `passPattern` and `failPattern`, `reload` and `capture` (both default false), and `debugMode` and `fullScreen` as in `wb_play`. Verdicts: `pass`, `pass, unattributed script errors`, `fail`, `timeout`, or `none` with a reason. A matching fail pattern or an own-addon script exception wins over a pass match. A shared log is best effort and never gives either pass verdict; a fail or timeout can still count. A lane with its own logs folder gives a proven log. Optionally capture the viewport at the verdict (no widgets, not on lane copies). Leaves Play and reads the mode back. Never saves or answers dialogs. One run per Workbench at a time. |
| `wb_save` | Save the world; it refuses an unnamed world, prefab edit mode and a world file in the game, Tools or Workshop folders, and a `path` argument (Save As was not reachable from the script API when tested) |
| `wb_undo_redo` | Undo or redo in the World Editor, or `status` (default): `canUndo` and `canRedo`, each `true`, `false` or `unknown`, read from the World Editor toolbar of a Workbench this MCP owns (started by this MCP, or by an MCP that has ended, same profile; Windows, English button names); nothing is pressed or opened, and no step names or history position are given. `unknown` with a reason: no Workbench on the port or not a configured one, Play mode, prefab edit mode, a dialog open, no world open, a world state that could not be read (also when the Workbench host is not this PC), or a window, toolbar or button that is missing, doubled, cut off or unreadable. Refused for any other Workbench. `undo` and `redo` check Edit mode and an open world just before acting and end with a fresh status. After a world is reloaded, Workbench can keep Redo enabled although nothing can be redone. |
| `wb_open_resource` | Open a resource in its Workbench editor. Reads the mode right before the open and refuses in Play mode or when the mode cannot be read. After a refused open, where the full state read is unsafe, it uses Ping and refuses unless the running project's Ping handler is this version's and unchanged since Workbench started. A `.gproj` is refused before anything is sent (start Workbench on a project with `wb_launch gprojPath`). A world (`.ent`) open is refused when the World Editor title shows unsaved changes (local Workbench on Windows only), and goes ahead with a warning when that cannot be checked; a layer this MCP created with `wb_layers` counts as unsaved until a save is confirmed or its layer file is written and the World Editor title reads clean. After a `.ent` opens, the reply names the world path Workbench reports (and its absolute path), the entity count and the sub-scene; it is an error when Workbench reports a different world than the one requested (both paths are named), reports no world path, or the world cannot be read back (the open was sent but is not confirmed, and it is not repeated). When a `.ent` open times out on the "File data structure of the world is obsolete" prompt, the reply says Workbench thinks the world's file layout is from an older version (a layer file beside the `.ent`, or none, where 1.9 opens a `<Name>_Layers` folder), that the user must answer it in Workbench, that No loads the world as it is and Yes converts it in memory, and that the next save may write the old layout again; `wb_resources createWorld` makes worlds in the layout that opens without it. Other resource kinds reply as before |
| `wb_execute_action` | Run a Workbench menu action by path; actions of other modules and the World Editor Plugins menus run with no world open. When the action opens a modal dialog the call returns within about 3 s of the call with the dialog listed as `wb_dialogs` lists it (the action keeps waiting for the dialog and its result is not known); a modal already open refuses the action before it is sent |
| `wb_reload` | Reload game scripts with Workbench's built-in `ReloadScripts` call and read the outcome from `console.log` (waits up to 300 s). It first calls a NET API function that does not exist (`EMCP_Mark_<16 hex>`), which writes one `(E): Failed to call not existing Net API function` marker line; only lines after it count. Replies: `Reload started after this request: finished` (the only success), `... compile failed`, `... not finished after <n> s`, `Not confirmed: <reason>`, `Reload not sent: <reason>`, `Workbench crashed: <log line>`, `Workbench exited during the reload`, `Reload refused` while an earlier reload of this MCP is waiting. `reload started after this request` is not necessarily the reload this call sent. To prevent a shared log, start Workbenches at least 1 s apart. If another running Workbench started in the same second as the log folder or the second before, the reply is `Not confirmed` because the log may be shared, even if their logs differ. A Workbench that already exited cannot be seen. Plugins through one menu action, Plugins > Reload, after `finished` only for `both` (see Known limitations) |
| `script_check` | Compile check with an error list (file, line, message, addon). The reply starts with `compiled` (the only success), `compile failed` or `not confirmed: <reason>`. `mode` `live` reloads the scripts of a Workbench this server started on its port, as `wb_reload` does (mode probe, marker line and `ReloadScripts`, each written only to that process), and lists the errors of that run; `headless` compiles the files on disk as `mod` compile does and does not reload an open Workbench; `auto` (default) is live when something listens on the port and headless only when the port is read and empty. On lanes W2 to W9, the live route reloads only this lane's owned Workbench and the headless route starts only this lane's exe. Refused for a Workbench this server did not start, several or unread listeners, play mode, a Workbench that does not answer, missing handlers, a reload still waiting, and a headless run while any Workbench is open. Warnings are counted per addon and listed only for `path` |
| `wb_projects` | List, locate or open loaded projects. `open` refuses a `.gproj` before anything is sent, and a `.ent` while the open world has unsaved changes (local Workbench on Windows only) |

The Windows helper is not a tool: one PowerShell process per server, started by the first read, behind the dialog, control,
window title and watcher reads, `capture_windows`, `capture_screenshot` and `capture_sequence`. It ends after 5 idle minutes or when the
server does. Only `wb_dialog_action` acts on a window through it, with UI Automation Invoke.

### Watcher records

Each watcher writes its report to `<Workbench PID>.json` in `~/.enfusion-mcp/watch`, and the file stays after that
Workbench and its watcher have ended. Nothing deletes it by age: a new watcher for the same PID overwrites it, and
`wb_watch stop` removes it only when it stops a running watcher. `wb_diagnose` shows only attributed records for this
session's Workbench and reports an unproved crash as `EXITED`. `wb_watch status` shows every renderable record
that is not `EXITED` or `CRASHED`, the three newest of those two, and any crash of the last 30 minutes; the rest are
only counted.

`EXITED` and `CRASHED` entries, and a `WATCHER DEAD` entry that says no process with that Workbench PID is running, are
history, not something running now. A `WATCHER DEAD` entry that says such a process is running does not tell whether it
is still that Workbench: Windows can give the PID to another process. To clear an entry, delete its `<PID>.json` from
that folder.

`owned` is what the record held when it was written. `wb_diagnose` shows `was owned` for an `EXITED` or `CRASHED` run,
and `owned at last report` (or `not owned at last report`) when the watcher is dead. `wb_watch status` still shows
`owned`.

## World Editor

Through the NET API, mostly in edit mode. `wb_prefabs` `getGuid` reads addon files and needs no Workbench.

| Tool | Purpose |
|---|---|
| `wb_entity_create` / `wb_entity_delete` | Create an entity from a prefab (refused into a locked layer; a `{GUID}path` whose GUID and path name different resources is refused before anything is created, and the reply names the ancestor prefab Workbench used); delete one by name |
| `wb_entity_list` / `wb_entity_inspect` | List entities; show one entity's components and properties. `wb_entity_inspect` lists the root properties and each component's (as `Class.name`, at most 50 per container and 200 rows) with value and origin: `instance`, `prefab {GUID}path` (a `.et` prefab or the `.ct` template a component inherits) or `default`. Origin names the nearest level, going up from the placed entity, whose value differs from the level above it; when two files set an equal value, the upper file is named. A type with no typed read is marked `(flag)` and follows the engine's set-directly flag |
| `wb_entity_modify` | Move, rotate (writes the `angles` vector `getWorldTransform` reads), rename, reparent; get, set and clear properties; edit arrays, also nested as `Comp.m_aObjs[2]`: `listArrayItems`, `addArrayItem` and `removeArrayItem` work on string, integer, boolean, float, vector, resource name and object arrays; `setArray` on all of these except object arrays. Every write is one undo step, read back, with the index checked; values are JSON; member indices range from -1 (append) to 1000000 and must fit the array; strings with a comma and empty strings are refused. An object array item that comes from an ancestor prefab cannot be removed; a value in a value array can, also one that came from the prefab, since the whole array is written as an override. An integer array takes any integer only when its script class declares `array<int>`; otherwise only `true`, `false`, `0` and `1`. Adding or removing an object array item is refused when not every member can be read back. Floats are stored with about 4 significant digits and named as stored. A write on an entity of a locked layer is refused; the read actions still work. `getProperty` gives the value the entity resolves (its own or inherited), an integer enum as `Name (number)`; `setProperty` on an integer enum or a text property with a fixed value list refuses a value outside the list and names the valid ones, and on a text property with no list stores the value and says it was not list-checked; `listProperties` leaves out empty script slots (`EOn*`, `_WB_*`) |
| `wb_entity_select` | Deselect, clear or read the selection (`getSelected`); `select` only locates the entity, clears the selection and says it did not select it (see [Known issues](KNOWN-ISSUES.md#known-issues)) |
| `wb_entity_duplicate` | Save a scene entity as a new prefab in an addon |
| `wb_component` | Add, remove or list an entity's components |
| `wb_layers` | List layers (each with its ID and locked and hidden state), create top-level layers, set and read the active layer, show layer info (visible, locked, active, and the entity count in its own sub-scene) and toggle a layer's lock; `isVisible`, `getInfo` and `toggleLock` take a layer name or its layer ID in the sub-scene given by `subScene`, and an unknown name or ID is an error that names the layers there; a new layer counts as unsaved until a save is confirmed or its layer file is written and the World Editor title reads clean, and `create` refuses a world `wb_save` would refuse |
| `wb_clipboard` | Copy, cut, paste and duplicate entities |
| `wb_terrain` | Terrain height at a point; world bounds |
| `wb_prefabs` | Turn a scene entity into a prefab (`createTemplate`) or make a child of an ancestor prefab (`createChild`, needs an open world) in a named addon, replying with path, GUID and the ancestor read back; after `createChild` the World Editor may show unsaved changes from the temporary entity, which `wb_save` or discarding the world's changes clears; set one value of an existing `.et` in a named addon (`setValue`: root property or a component the file already overrides, saved in place, no world needed, refused in play mode), replying with the old value, the value read back after a reload and the lines that changed on disk; the same four array actions, with the same rules per array type, on a component of an existing `.et` (`componentClass`, nested `propertyPath` below it; writes need a world open in World Editor so each is an undo step, the component must be overridden in the file, Workbench must read that very file, and the reply lists the changed lines on disk). A prefab array edit is saved at once. Undo changes only the editor; the file keeps the edit until the prefab is saved again. Saving writes every float in the file at engine precision (about 4 significant digits), including untouched fields. Also save prefabs, look up GUIDs, ancestors and paths |
| `wb_read_props` | Resolved property values of a prefab or config, read through Workbench: scalar arrays, floats with enough digits to read back exactly, integer enums as `Name (number)`; `direct` means the file sets a value that differs from its parent file's (for other types than numbers, enums, booleans, strings, resource names, 3D vectors and float arrays, the engine's set-directly flag, which can reflect the parent file for a component this file does not override) |
| `scenario_create` | Place Scenario Framework objectives or Conflict bases in the open world |

## Other Workbench editors

| Tool | Purpose |
|---|---|
| `wb_resources` | Register resources, rebuild databases, get info, open. `register` and `rebuild` work in edit mode or with only the project open (no world), and are refused in play mode. `register` refuses a relative or missing path and a file that already has a `.meta` (an image's `<stem>.edds.meta`), before Workbench is called; its reply names the `.meta` Workbench wrote and its GUID, and is an error when no `.meta` exists on disk after Workbench answers ok. `getInfo` is an error when Workbench reports a failure. `open` of a `.ent` or `.gproj` is refused while the open world has unsaved changes. `createWorld` writes a new sub-scene world into the addon named by `projectPath` or `modName` (no default; protected addons, game, Tools and Workshop folders are refused): `path` is the new addon-relative `.ent`, `parent` is the parent world as `{GUID}path.ent` (take it from `asset_search` or `game_read`, never type it from memory). It writes `<Name>.ent` (a `SubScene` and `Layer default { Index 0 }`) and an empty `<Name>_Layers/default.layer`, the layout Workbench 1.9 opens without the obsolete-structure prompt. Both files are created new and nothing is overwritten: it refuses before writing anything when the `.ent`, the `.layer`, the `.ent.meta` or a `<Name>_default.layer` beside the `.ent` exists, and removes only what it created if a write fails part way. It then registers the `.ent` through the same call as `register` and replies with every file written, the `.meta` and the GUID; open the world with `wb_open_resource`. When Workbench is not running on the project or refuses, the files stay, the reply is an error that says the world is not registered yet, and `wb_resources register` with the absolute `.ent` path finishes it once Workbench runs |
| `wb_texture_import` | Import an absolute PNG, TGA, TIF, TIFF or DDS path into the addon named by `projectPath` or `modName`. Choose `preset`: `ui`, `color`, `normal`, `normalmap`, `mask`, `mask2` or `unspecified`. Optional `mips` and `colorSpace` (`none`, `toSrgb`, `toLinear`) apply to all platforms. Reimport requires `reimport: true`, keeps the GUID and returns the previous meta. Requires an owned local Workbench in edit mode or with only the project open. Rebuilds PC and checks for a new `.edds` and matching settings; a failed check does not undo writes. |
| `wb_script_editor` | Read and edit lines in the Script Editor; line numbers are 1-based as the editor shows them. `getLinesCount` can be one more than the file's line count (the empty line after a final newline, seen live as 81 for an 80-line file) |
| `wb_localization` | Read and edit localization tables |
| `wb_validate` | Check a registered texture's import settings and file name suffix with Workbench's own texture validator |

## Prompts and resources

| Name | Purpose |
|---|---|
| `create-mod` | Guided workflow from a description to a new mod |
| `modify-mod` | Guided workflow to change an existing mod |
| `server-mod` | Guided workflow for a server-side mod through config overrides |
| `enfusion://class/{className}` | Documentation of one API class |
| `enfusion://pattern/{patternName}` | A mod pattern |
| `enfusion://group/{groupName}` | An API group and its classes |

## Profile sessions

Which tools a session with a [profile](CONFIGURATION.md#profiles) can list. A tool marked `no` is not registered for the session: use stdio. A tool marked `yes` can still be left out by `ENFUSION_TOOLSET` or `ENFUSION_TOOLS`.

The file writers marked `yes` require non-empty `writeRoots` and an offline addon. They create files exclusively, including over stdio. `menu_create` checks the script and layout together; `scenario_create_conflict` checks the mission and world files, their metadata, and every generated layer together. If any output exists at preflight, nothing is written. A failed batch reports its leftovers rather than removing them.
Over stdio these writers use the on-disk spelling of the addon and its existing parent folders and refuse junctions or symlinks anywhere in the destination's parent path.

In a profile session, `log_read`, `log_watch` and `script_errors` read only that profile's own Workbench runs; game and server logs work as before. A reply names only Workbenches the profile launched; others are counted, never named. Explicit Workbench log choices are refused, and the reply says why: `log_read` `path`, `session` with `source: "workbench"` and a log root as `source`; `log_watch` `source: "path"`; `script_errors` `logPath`. Use stdio to read those.

Profile `wb_launch` needs the absolute on-disk path of a `.gproj` inside the profile's `writeRoots` and current handlers already installed. It starts only the profile's lane, or shares that profile's recorded run on the exact project without granting ownership.

Profile `wb_close` on W1 requires the same profile, lane and booking proof. It takes `grant` or uses the server grant, like `wb_launch`. Omit `save` or pass `save: false`. Without `force`, Workbench must own the port and its visible windows on the recorded desktop must show a clean World Editor title. This works on both the normal and hidden desktop. Older records with no `desktop` field refuse an unforced close. With `force`, unsaved changes can be lost. `save: true` is refused; save in Workbench or from a stdio session first. Handler installation and cleanup still require stdio.

The `Lane` column says what a tool does: `none` (never writes into an addon folder or into Workbench, game or server state), `read` (also reads the state of a lane's Workbench, game or server processes, and writes neither) or `acting` (can do one of those writes, moves or deletes, or acts on those processes), or `lifted` (acting, but on `W2` to `W9` it acts on this lane's own Workbench only). A `lifted` tool is `net only` (sends NET API requests, writes no file), `writes files` (refused on `W2` to `W9`; for `wb_prefabs` and `wb_resources` only the actions that write) or `own check` (uses its own launch or runtime ownership checks). On a lane other than `W1`, acting tools and tools without a class refuse.

| Tool | Profile session | Lane |
|---|---|---|
| `addon_deps` | yes | none |
| `addon_git_guard` | no | acting |
| `animation_graph` | no | acting |
| `api_search` | yes | none |
| `asset_search` | yes | none |
| `audio_inspect` | no | none |
| `building_setup` | no | acting |
| `capture_screenshot` | no | read |
| `capture_sequence` | no | read |
| `capture_viewport` | no | acting |
| `capture_windows` | no | read |
| `coalition_doctor` | no | none |
| `coalition_pr_synopsis` | no | none |
| `component_search` | yes | none |
| `config_create` | yes | acting |
| `config_override` | no | acting |
| `economy` | no | acting |
| `env_check` | no | read |
| `game` | no | lifted: own check |
| `game_browse` | yes | none |
| `game_duplicate` | no | lifted: writes files |
| `game_read` | yes | none |
| `gamemode_scaffold` | yes | acting |
| `gearscript_inspect` | no | none |
| `layer_edit` | no | acting |
| `layout_create` | yes | acting |
| `layout_recipe` | yes | acting |
| `log_read` | yes | read |
| `log_sessions` | yes | none |
| `log_watch` | yes | read |
| `menu_create` | yes | acting |
| `mission_border` | no | none |
| `mission_git` | no | acting |
| `mission_inspect` | no | none |
| `mission_names` | no | none |
| `mission_pr_draft` | no | acting |
| `mission_preflight` | no | lifted: own check |
| `mission_qa_lint` | no | none |
| `mission_server` | no | lifted: own check |
| `mission_test_addon` | no | acting |
| `mission_validate` | no | none |
| `mod` | no | acting |
| `pak_extract` | no | lifted: own check |
| `pak_search_text` | no | none |
| `prefab` | no | acting |
| `project` | no | acting |
| `release_audit` | no | none |
| `resource_resolve` | yes | none |
| `runtime_call` | no | lifted: own check |
| `runtime_inspect` | no | lifted: own check |
| `scenario_create` | no | lifted: net only |
| `scenario_create_conflict` | yes | acting |
| `script_check` | no | lifted: own check |
| `script_create` | yes | acting |
| `script_errors` | yes | read |
| `server` | no | lifted: own check |
| `server_config` | yes | acting |
| `server_params` | no | none |
| `wb_cleanup` | no | acting |
| `wb_clipboard` | no | lifted: net only |
| `wb_close` | yes | lifted: own check |
| `wb_component` | no | lifted: net only |
| `wb_connect` | no | read |
| `wb_control_action` | no | acting |
| `wb_controls` | no | read |
| `wb_diag_menu` | no | acting |
| `wb_diagnose` | yes | read |
| `wb_dialog_action` | no | acting |
| `wb_dialogs` | no | read |
| `wb_entity_create` | no | lifted: net only |
| `wb_entity_delete` | no | lifted: net only |
| `wb_entity_duplicate` | no | lifted: writes files |
| `wb_entity_inspect` | no | lifted: net only |
| `wb_entity_list` | no | lifted: net only |
| `wb_entity_modify` | no | lifted: net only |
| `wb_entity_select` | no | lifted: net only |
| `wb_execute_action` | no | lifted: writes files |
| `wb_handlers` | no | acting |
| `wb_knowledge` | yes | none |
| `wb_launch` | yes | lifted: own check |
| `wb_layers` | no | lifted: net only |
| `wb_layout_preview` | no | acting |
| `wb_localization` | no | lifted: net only |
| `wb_native_probe` | no | read |
| `wb_open_resource` | no | lifted: net only |
| `wb_play` | no | lifted: net only |
| `wb_play_test` | no | lifted: own check |
| `wb_prefabs` | no | lifted: writes files |
| `wb_projects` | no | lifted: net only |
| `wb_read_props` | no | lifted: net only |
| `wb_reload` | no | lifted: net only |
| `wb_resources` | no | lifted: writes files |
| `wb_save` | no | lifted: writes files |
| `wb_script_editor` | no | lifted: net only |
| `wb_state` | no | read |
| `wb_stop` | no | lifted: net only |
| `wb_terrain` | no | lifted: net only |
| `wb_texture_import` | no | lifted: writes files |
| `wb_undo_redo` | no | lifted: net only |
| `wb_validate` | no | lifted: net only |
| `wb_watch` | no | acting |
| `wiki_read` | yes | none |
| `wiki_search` | yes | none |
| `workshop_info` | no | none |
| `workshop_lookup` | yes | none |
| `workshop_publish` | no | acting |
| `world_diff` | no | none |

### Workshop update preview

Set `ENFUSION_WORKSHOP_PUBLISH=1` in the server environment to enable `workshop_publish`.
It is an `acting` tool: profiles cannot call it, and only W1 or an unset lane can preview.
`dryRun` defaults to `true` and `confirm` defaults to `false`. The combination
`dryRun: false` and `confirm: true` is refused. Every other flag combination only previews.

Provide the exact addon folder as `projectPath`, or select one child of `ENFUSION_PROJECT_PATH`
with `modName` or `ENFUSION_DEFAULT_MOD`. Media and output paths must already exist outside
protected locations. `addonsDirs` supplies search folders; an empty or omitted list uses
`ENFUSION_ADDONS_DIR`, if set. `timeoutSec` is accepted but unused.
The reply shows canonical paths in an unverified argument vector, not an instruction to run it.
The link comes from the project GUID and does not verify that a Workshop page exists.
No process starts, no files are changed, and nothing is uploaded.
