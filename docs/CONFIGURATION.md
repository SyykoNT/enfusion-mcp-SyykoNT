# Configuration

All settings are optional. Order of precedence: environment variables, then `~/.enfusion-mcp/config.json`,
then `enfusion-mcp.config.json` in the repository root (see `enfusion-mcp.config.example.json`), then the
defaults.

If the repository root's `enfusion-mcp.config.json` or `~/.enfusion-mcp/config.json` contains invalid JSON, the server ignores that file and logs a warning with its path and `invalid JSON`, without quoting the file contents.

With `ENFUSION_PROJECT_PATH` unset, tools write into addons under `My Games\ArmaReforgerWorkbench\addons`, but
never into Workshop downloads there (folders with `ServerData.json`) or into the game's Workshop cache. This
works only when that folder is a real folder: where it is a link to the game's Workshop cache (the COALITION guide
sets one up), writes there are refused (see [COALITION missions](COALITION.md)).

## Dependencies and `-addonsDir`

The `addonsDir` that `wb_launch` and `mod` compile, pack and build pass to Workbench as `-addonsDir` is
`ENFUSION_ADDONS_DIR` from the environment, else `addonsDir` from the JSON config file, else none.
`ENFUSION_PROJECT_PATH` is not added to it. Set it when an addon depends on local addons (comma-separated folders; list
every folder that holds a dependency).

A non-empty `addonsDirs` on `wb_launch` replaces it for that one launch only; an empty list keeps the setting. It is not
applied to a Workbench that is already running.

## Settings

Where this page says a lane, lanes file, profiles or toolset setting refuses to start, the server serves no tools and answers
the client with a fixed refusal: see [Workbench lane refusals](KNOWN-ISSUES.md#workbench-lane-refusals) and [Toolsets](#toolsets).

| Environment variable | Config key | Default |
|---|---|---|
| `ENFUSION_WORKBENCH_PATH` | `workbenchPath` | `C:\Program Files (x86)\Steam\steamapps\common\Arma Reforger Tools` |
| `ENFUSION_GAME_PATH` | `gamePath` | The `Arma Reforger` folder next to the Tools folder |
| `ENFUSION_PROJECT_PATH` | `projectPath` | `Documents\My Games\ArmaReforgerWorkbench\addons` (OneDrive Documents detected) |
| `ENFUSION_PACKED_PATH` | `packedPath` | `Documents\My Games\ArmaReforgerWorkbench\packed` |
| `ENFUSION_ADDONS_DIR` | `addonsDir` | None. Passed to Workbench as `-addonsDir` (comma-separated); see [Dependencies and `-addonsDir`](#dependencies-and--addonsdir) |
| `ENFUSION_WORKSHOP_PATH` | `workshopPath` | `Documents\My Games\ArmaReforger\addons`, the game's Workshop download cache. Read, never written |
| `ENFUSION_DEFAULT_MOD` | `defaultMod` | None. Set at runtime to the addon `wb_launch` opens |
| `ENFUSION_PROTECTED_ADDONS` | `protectedAddons` | None. Addons no tool writes into, by `.gproj` GUID, ID or folder name (comma-separated) |
| `ENFUSION_GITHUB_OWNERS` | `githubOwners` | None. GitHub users or orgs (comma-separated) whose repos `addon_git_guard install` treats as yours; a repo with any other `origin` needs `sharedRepoOk` |
| `ENFUSION_SERVER_PATH` | `serverPath` | Steam's `Arma Reforger Server` folder if installed, else `~/.enfusion-mcp/server` |
| `ENFUSION_SERVER_PROFILE` | `serverProfilePath` | `~/.enfusion-mcp/server-profile` |
| `ENFUSION_CLIENT_PROFILES` | `clientProfilesRoot` | `~/.enfusion-mcp/client-profiles`, where `game launch` records the clients it started |
| `ENFUSION_STEAMCMD_PATH` | `steamcmdPath` | `~/.enfusion-mcp/steamcmd` |
| `ENFUSION_WORKBENCH_HOST` | `workbenchHost` | `127.0.0.1` |
| `ENFUSION_UPDATE_CHECK` | | Off. Exactly `1` enables the [optional exact-build notice](#optional-exact-build-notice) in `env_check` on Windows stdio. |
| `ENFUSION_BUILD_RECORDS` | | None. Semicolon-separated absolute paths on fixed Windows drives to JSON deployment records. `env_check` shows the build last recorded on disk for each lane |
| `ENFUSION_INTEGRATION_REF` | | None. A Git ref in the local checkout. `env_check` compares recorded versions and tool lists against it without fetching |
| `ENFUSION_WORKBENCH_PORT` | `workbenchPort` | `5775`. Workbench itself moves its NET API port only through the `NetAPI_Port` value (REG_DWORD) under `HKEY_CURRENT_USER\Software\Bohemia Interactive\Arma Reforger Workbench\Workbench` and ignores a `-netApiPort` launch argument; set this to the same port. Overrides the lane's port (see below). With a lane set, the whole value (spaces around it aside) must be digits from 1 to 65535 |
| `ENFUSION_WORKBENCH_LANE` | | None. The Workbench lane this server serves, `W1` to `W9` (any case). Set to the empty string `""` it counts as not set. Any other value refuses to start. A config file cannot set the lane. `W2` to `W9` also refuse to start without a port from `ENFUSION_WORKBENCH_PORT` or the lanes file |
| `ENFUSION_LANES_FILE` | | None. A UTF-8 JSON file keyed by lane name, each value `{ "exe": "...", "netApiPort": 5776, "identity": "..." }` (`identity` optional, a non-empty string when given). Read only when a lane is set; a file that is missing, unreadable or not valid JSON refuses to start. The whole file is checked, so any key other than `W1` to `W9` (upper case) or any malformed entry refuses, even one for another lane. A repeated lane key refuses. The file name of every entry's `exe` counts as a Workbench process, besides the stock exe. That file name must start with an ASCII letter, digit or `_`, then use letters, digits, space and `_ . ( ) + -`, and end in `.exe` (folder names are not checked); a name that breaks this rule refuses at start |
| | `.wb-port` file | None. A file holding a NET API port number, in the project path or a parent folder. The lowest port source before `5775`; see [NET API port and lanes](#net-api-port-and-lanes) |
| `ENFUSION_EXTRACTED_PATH` | `extractedPath` | An `extracted` folder next to the addons folder, if one exists |
| `ENFUSION_MCP_DATA_DIR` | `dataDir` | The bundled `data/` folder |
| `ENFUSION_FORBIDDEN_DIRS` | | None. Extra folders no tool writes into (comma-separated). The game and Tools installs, the game's Workshop cache and Workshop downloads (folders with `ServerData.json`) are always refused |
| `ENFUSION_WORKBENCH_PROFILE` | | Workbench profile folder used to find its `logs/`; detected when not set. The runtime tools write their token file under its `profile` subfolder (not set: under `My Games\ArmaReforgerWorkbench\profile`) |
| `ENFUSION_RUNTIME_CALLS` | | Off. Exactly `1` (spaces around it aside) makes `runtime_inspect`, `runtime_call` and `wb_diag_menu` eligible; any other value leaves them out. `ENFUSION_TOOLSET` and `ENFUSION_TOOLS` can still leave them out. Environment only: a config file cannot set it. See [Runtime calls](#runtime-calls) |
| `ENFUSION_RUNTIME_ALLOWLIST` | | None. A UTF-8 JSON file naming what `runtime_call` may call. Environment only. See [Runtime calls](#runtime-calls) |
| `ENFUSION_WORKBENCH_LOCK` | | None. A shared lock file for Workbench; `mod compile`, `pack` and `build` name its `owner:` line when they refuse because Workbench is open |
| `ENFUSION_WORKBENCH_DESKTOP` | | `normal` or `hidden`, ignoring surrounding whitespace. Empty or unset means `normal`. Other values refuse a start. The Workbench launch record's `desktop` field holds `Default` for a normal launch or the private desktop name for a hidden launch. `hidden` starts Workbench on a new Windows desktop without switching to it. A failed private start is never retried on the normal desktop. |
| `ENFUSION_WORKBENCH_GRANT` | | Optional opaque proof supplied by the server launcher. A profile launch or close uses the call's `grant`, else this value, else no proof. The launch record holds a fresh salt and an HMAC-SHA-256, or `none` without a salt. Stdio does not take a proof for close. |
| `ENFUSION_WORKBENCH_GRANT_REQUIRED` | | `1` requires a nonempty server grant for a profile launch or close. An explicit `grant` must match it. `0`, empty or unset leaves the proof optional. Surrounding whitespace is ignored; any other value refuses profile launches and closes. |
| `ENFUSION_TEXT_STYLE` | | Unset. Only `strict` enables `release_audit` G4/G5 (commit attribution) and T2 (public text style), the `addon_git_guard` commit-msg stripper install, and `workshop_info` text style checks. Workshop length limits and the default pre-commit guard are independent of this setting. Existing Git hooks stay on disk and still run; see [Tools](TOOLS.md#release) |
| `ENFUSION_WORKSHOP_PUBLISH` | | Off unless the environment variable is exactly `1`. Enables the offline `workshop_publish` preview on W1 or with no lane, outside profiles. `dryRun` defaults to `true`, `confirm` to `false`. `dryRun: false` with `confirm: true` is refused. No publish or upload path is enabled. |
| `ENFUSION_LOG_ROOTS` | `logRoots` | None. Extra folders `log_watch`, `log_sessions` and `log_read` may read logs under (comma-separated), besides the server profile, client profiles, Workbench and game log folders |
| `ENFUSION_COALITION_TOOLS` | `coalitionTools` | Off. `on`, `1` or `true` (any case; `true` in the config file) makes the [COALITION mission-making tools](COALITION.md) eligible. `ENFUSION_TOOLSET` and `ENFUSION_TOOLS` can still leave them out. Unset or any other value leaves them off |
| `ENFUSION_TOOLSET` | | `all`. Selects `all`, `core`, `modding`, `missions` or `coalition`, ignoring case and surrounding spaces. Environment only. See [Toolsets](#toolsets) |
| `ENFUSION_TOOLS` | | Unset. Comma-separated `+name` and `-name` adjustments to the preset. Environment only. See [Toolsets](#toolsets) |
| `ENFUSION_SCRIPT_AUTH` | `scriptAuth` | `rules`. How the watchdog answers Workbench's "Script Authorization Required" dialog, in a Workbench it watches under a launch record that lets it act (see [Safety notes](SAFETY.md#the-watcher)). `rules`: Yes for a script call from an addon that Workbench loaded, No for a script that is in none of them; a request to run a program (`Workbench.RunCmd`, `Workbench.RunProcess`) and a dialog it cannot read are left open and reported, for the agent to answer with `wb_watch answer`. `all`: Yes to All on every request, program runs included; set it only if you trust every addon you load. `off`: report only. A watcher that a session with a [profile](#profiles) starts answers no dialog. Any other value is read as `rules` and logged once. The server never uses `-scriptAuthorizeAll` |
| `ENFUSION_DIALOG_MODE` | | `confirm`. `strict` denies every control, exact and built-in entries included. `confirm` and `open` are the same: only an exact entry allows a press (see [Dialog policy file](#dialog-policy-file)). Acting on controls is turned off in this version in every mode: for them the mode only shapes the verdicts `wb_controls` shows. Any case. Any other value shows every control `denied` until it is fixed; it never falls back to `open`. Environment only |
| `ENFUSION_DIALOG_POLICY` | | None. Path of a UTF-8 JSON file of dialog policy entries, read at each use, at most 64 KB, checked by size before it is read; see [Dialog policy file](#dialog-policy-file). A file that cannot be read, is not valid UTF-8, holds text that is not well-formed, or does not match the schema makes every verdict `denied` (so nothing is pressed) and `wb_dialogs` says why. So does a file inside an addon or project folder (see [Where the file may be](#where-the-file-may-be)). For control entries the file only shapes the verdicts `wb_controls` shows: acting is turned off in this version. Environment only |
| `ENFUSION_CRASH_LOGS_DIR` | `crashLogsDir` | `Workbench Crash Logs` beside the Workbench profile folder (for the default profile, `Documents\My Games\Workbench Crash Logs`). Crash and log files are copied here, because a new Workbench start removes the older log folders: finished Workbench runs that crashed are copied before a W1 `wb_launch` over stdio or a headless `mod` compile, pack or build, and when a watcher attaches (see [Troubleshooting](KNOWN-ISSUES.md#troubleshooting)). A profile `wb_launch` copies earlier crashes from the lane's whole log root only on W1 with a free port, before requesting an end for a witnessed CrashReporter left by the calling profile's own dead run. A Workbench the server watches is copied when it crashes; then that Workbench's own CrashReporter is ended without sending a report, only when the watcher saw that Workbench owned as it started and its start time is known, and never while per-profile ownership is active (the watcher was started for a [profile](#profiles), or the launch record of that PID carries one); otherwise it is left running and the report says so. A setting inside the game, Tools or Workshop folders or an `ENFUSION_FORBIDDEN_DIRS` folder, or one that cannot be read, is refused: the default folder is used (none, if that is refused too) and `env_check` says why |
| `ENFUSION_WB_AUTOWATCH` | `autoWatch` | On. Any live call attaches a watcher by itself to the Workbench on the NET API port of this PC, whoever started it. `off`, `0`, `false` or `no` (any case) turns that off; `on`, `1`, `true` and `yes` keep it on. Any other value is off, with one warning in the log |
| `ENFUSION_HTTP_PORT` | | Unset or empty: the server talks over stdio and opens no listener. A port from 1 to 65535 (spaces around it aside): [shared HTTP mode](#shared-http-mode) on that port instead of stdio. Environment only: a config file cannot set it. Any other value, or a port that is not available, refuses to start; there is no fallback to stdio |
| `ENFUSION_PROFILES_FILE` | | None. A UTF-8 JSON file of named [profiles](#profiles) for shared HTTP mode, read once at start. Environment only: a config file cannot set it. Outside HTTP mode it is ignored with one warning. The server refuses to start (one fixed line that lists the setting variables that are set, not the reason, the file path or file content) when the file cannot be read or breaks a rule under [Profiles](#profiles) |
| `ENFUSION_MCP_DEBUG` | | Any value turns on debug logging (stderr) |

`capture_screenshot` and `capture_sequence` save every capture as a new file under `~/.enfusion-mcp/captures`. This
folder has no setting, and the server does not delete old captures. A sequence's contact sheet is
`sequence-<UTC time>-<pid>-<window>.png`; with `frames: true` each frame is
`sequence-<UTC time>-<pid>-<window>-f<nn>.png`.
`capture_viewport` saves there too, as `viewport-*.png` or `.bmp`. The engine writes into its `viewport-staging` subfolder first.

## Toolsets

Select a [preset](TOOLS.md#toolsets) with `ENFUSION_TOOLSET`. Unset, empty or all spaces means `all`. Then apply `ENFUSION_TOOLS` entries from left to right. Tool names are case-insensitive. Surrounding spaces on each entry are ignored, and empty entries are skipped. A later entry for the same tool wins.

The settings apply to every session on the server. They can only narrow the tools allowed by a profile and the tool opt-ins. `+name` can add a tool to the selected list only if the session is otherwise eligible for it.

The server refuses to start for an invalid preset or the first invalid adjustment, in that order:

- `ENFUSION_TOOLSET is not all, core, modding, missions or coalition. The server did not start: fix ENFUSION_TOOLSET in this server's MCP config and restart it.`
- `ENFUSION_TOOLS entry <n> is not +name or -name of a known tool. The server did not start: fix that entry in this server's MCP config and restart it.`

`<n>` starts at 1 and counts empty entries. If no tools are left, initialization succeeds without a `tools` capability, and `tools/list` and `tools/call` return JSON-RPC error `-32601` (method not found).

`tools/list` is authoritative for the session, even if a reply from `wb_diagnose` or `wb_launch` says all `wb_*` tools are available.

## Dialog policy file

`ENFUSION_DIALOG_POLICY` names a JSON file of the dialog answers `wb_dialog_action` may press, besides the three built-in register answers, and through its [control entries](#control-entries) it shapes the verdicts `wb_controls` shows (acting on controls is turned off in this version). It holds exact entries only. Every key is checked; an unknown key, a bad value or a repeated id makes the whole file bad.

```json
{
  "version": 2,
  "entries": [
    { "id": "quit-no", "windowClass": "<class from wb_dialogs>", "title": "Quit", "bodyHash": "<64 hex characters from wb_dialogs>", "buttons": ["Yes", "No", "Cancel"], "button": "No" },
    { "id": "notice-close", "windowClass": "<class from wb_dialogs>", "title": "Notice", "bodyHash": "<64 hex characters from wb_dialogs>", "buttons": ["OK"], "close": true }
  ],
  "auto": ["quit-no"]
}
```

| Key | Meaning |
|---|---|
| `version` | Required, `2`. A `1` file is bad as a whole: its body hashes do not include depth |
| `entries[].id` | Required. Lower case letters, digits and hyphens, at most 64; not repeated and not a built-in id (`register-cancel`, `register-as-model`, `register-as-animation`) |
| `entries[].windowClass` | Required. The window class `wb_dialogs` shows, exactly, 1 to 300 characters |
| `entries[].title` | Required. The window title exactly (same case and white space), 1 to 300 characters |
| `entries[].bodyHash` | Required. The body hash `wb_dialogs` shows: 64 lower-case hexadecimal characters, over every body node's depth, type and name |
| `entries[].buttons` | Required. Every body button name of the dialog, exactly as shown, in the dialog's order, none twice |
| `entries[].button`, `entries[].close` | Exactly one of the two. `button`: the exact name of one of those buttons (the `&` access key and case count); it never matches the title bar's Close button. `close`: the literal `true`; the entry names the title bar's Close button and never a body button. The old string `[title bar Close]` is not a name for Close: an entry with it as `button` makes the file bad |
| `auto` | Ids of entries of this file. Checked, but it does nothing in this version: no watcher reads it. Only `button` entries: an id of a `close: true` entry makes the file bad. A built-in id or any other id makes the file bad |

Copy each dialog's window class, title, body hash and button names from wb_dialogs; a dialog's control is `allowed` only by an entry that names all four.

To write an entry: open the dialog, run `wb_dialogs`, and copy from its lines `class` into `windowClass`, `title` into `title`, `body hash` into `bodyHash` and every `button` line's name, in order, into `buttons`; then name the one button to press. Two synthetic examples, for matchable boxes (no stateful control) whose answer discards unsaved work and so is never built in: `Yes` on a "modified outside, reload?" box and `No` on a "save changes?" box. Replace the placeholders with what `wb_dialogs` shows for your own dialog.

```json
{
  "version": 2,
  "entries": [
    { "id": "reload-yes", "windowClass": "<class>", "title": "<title>", "bodyHash": "<body hash>", "buttons": ["Yes", "No"], "button": "Yes" },
    { "id": "save-no", "windowClass": "<class>", "title": "<title>", "bodyHash": "<body hash>", "buttons": ["Yes", "No", "Cancel"], "button": "No" }
  ]
}
```

A body that lists files or other changing text has another hash each time, and a dialog with a stateful control (a tree, list or check box) cannot be matched by a file entry at all.

What is recorded on Workbench 1.9.0.42: the save prompt ("World editor - closing") has a file `Tree`, so it is unmatched and a file entry cannot answer it. The leak assert and the reload prompt were not raised and are not recorded. The examples above are not recordings of them.

The reasons the file is refused, after `ENFUSION_DIALOG_POLICY <file>: `:

- `version 1 body hashes do not include depth; copy "bodyHash" again from wb_dialogs and set "version": 2`
- `entries.<n>: "<key>" is no longer allowed: an entry names its dialog only by its exact "windowClass", "title" and "bodyHash" from wb_dialogs` (for `titleContains`, `textContains`, `titlePattern`, `textPattern`)
- `entries.<n>: "textHash" is no longer allowed: copy "bodyHash" from wb_dialogs`
- `entries.<n>: an entry needs "windowClass" (the window class), "title" (the exact title), "bodyHash" (the body hash wb_dialogs shows) and "buttons" (every body button name, each once)` (also for an empty `buttons` list)
- `entries.<n>.bodyHash: must be the 64-character lower-case body hash wb_dialogs shows`
- `entries.<n>.buttons: names "<name>" twice`
- `auto names "<id>", which is not an entry of this file`
- `not valid UTF-8` (one leading byte order mark is accepted)
- `entries.<n>.<key>: not well-formed text` and `auto: not well-formed text` (a lone surrogate such as a `\uD800` escape, or U+FFFD, in that string)

A control is `allowed` only with exactly one matching entry that names it: with none or two or more it is `denied`. An entry matches only a dialog read completely and as trusted text. Otherwise the dialog is unread, with `not well-formed text in a <type> node` (a window title, window class, window-list text, or node type, name or class with a lone surrogate), `missing text in a <type> node` (one of those is null or missing), `text may be cut in a <type> node` (a title or window-list text that may be incomplete, or a window or window-list child with a failed native read, which never counts as empty text), `child windows not read in a Window node` (a classic box, class `#32770`, whose child windows the window list did not read) or `window title differs between reads`. The entry also needs a dialog with a clean title bar (only the system buttons and menu), at least one body button, no stateful control (a check box, radio button, edit field, list, custom or unnamed control and the like, in the body or as the root element; the one exception is the built-in entries below) and no button name twice. Three entries are built in, `register-cancel`, `register-as-model` and `register-as-animation`: they allow `Cancel`, `as Model` and `as Animation` on the register resource prompt as recorded on Workbench 1.9.0.42 (a `QMessageBox` window root with no title bar, its text naming one path that ends in `.fbx`). `Cancel` answers that prompt whatever the file; `as Model` and `as Animation` need an existing regular `.fbx` file inside a write root. That prompt holds a check box (`The same for all FBX files`), which only these entries pass over; `as Model` and `as Animation` also need it read `off`, and no file entry matches the prompt. The deny list (Publish, Workshop, upload, Script Authorization, running a program, every CrashReporter dialog) cannot be changed by any entry, nor can the rule that a register resource dialog only ever has Model, Animation or Cancel allowed. The exact rules are in [SAFETY.md](SAFETY.md).

Limits that are accepted: (1) there is no verdict by mode: every dialog needs an exact entry, a one-button box too. (2) The save prompt, the leak assert and the reload prompt have no built-in entry; the save prompt is unmatched (its file `Tree`), and the other two are not recorded. (3) A dialog with a stateful control is reported only, and no entry allows anything there (the one exception is limit 6). (4) The names inside a clean title bar are not in the body hash; only the system buttons and menu are allowed there. (5) A node that is no UI Automation control element is not counted. (6) The register resource prompt of 1.9.0.42 is answered only by the built-in entries. (7) A second file name whose extension has 7 or more characters is not counted as a second file end. (8) A dialog that no entry names is answered by hand in Workbench. The watchdog's own answers are unchanged: the Script Authorization answer set by `ENFUSION_SCRIPT_AUTH` (and `wb_watch answer`), and Ignore on the diag leak assert. (9) The id expiry and the `wb_dialogs` time cap use the system time. (10) A file entry cannot name a title or button that holds U+FFFD. (11) Only a check box's state is read; `wb_dialogs` shows the state of every check box, the root element's, the title bar's and those past the 50 listed body nodes too, holds it in the dialog id, and `wb_dialog_action` compares it before it presses.

## Runtime calls

`runtime_inspect`, `runtime_call` and `wb_diag_menu` exist only with `ENFUSION_RUNTIME_CALLS=1`. They need the handler scripts in the
Workbench (`wb_launch` installs them) and a running Play session.

The allowlist file holds a JSON array of at most 63 entries (a leading BOM is allowed):

```json
[{ "addon": "MyTestAddon", "componentClass": "MY_CounterComponent", "method": "Bump", "returnType": "int" }]
```

| Key | Value |
|---|---|
| `addon` | One folder name under the project path whose `Scripts/Game` holds a `.c` file that declares `class <componentClass>` (outside comments and strings; `modded class` does not count; linked files and folders are skipped). This is a sanity check against typos and stale entries, **not a security boundary**: it does not prove which addon's code Play runs, and a `modded class` in another loaded addon can change what an allowed method does. Classes from packed addons or the base game cannot be listed |
| `componentClass`, `method` | Identifiers of up to 64 characters, matched case-sensitively. A pair may appear once. These two are the limit of what can be called |
| `returnType` | `void`, `int`, `float`, `bool`, `string` or `vector`; it must fit the method |

The file is read once per server session, at the first runtime tool call, and that result holds until the session ends;
restart the session after an edit.

At its first use a session writes one token file to `EnfusionMCP\runtime\` under the Workbench profile's `profile`
folder. It never deletes that file after writing it, so each session leaves one file there; at session close or normal
process exit a log line names the folder. A left file is harmless, because a token works only for the session that holds
it, and you can remove it by hand.

| Allowlist | `runtime_inspect` and `wb_diag_menu` | `runtime_call` |
|---|---|---|
| Variable unset or empty | Works | Refused: `no runtime allowlist` |
| Empty array | Works | Refused: `not allowlisted` |
| Missing file, a folder, unreadable, not UTF-8, not JSON, not an array, a bad entry (named by its index, from 0), more than 63 entries, or an entry its addon does not back | Refused | Refused |

### Where the file may be

A policy file kept inside an addon or project folder stops every dialog verdict after this change: move it out. It denies every control verdict too. The check follows junctions and links to the file's real path, then refuses it when a folder above it holds a `.gproj` (any case), or when it lies inside `ENFUSION_PROJECT_PATH`, an `ENFUSION_ADDONS_DIR` folder, the packed addons folder, the dedicated server, SteamCMD, server profile or client profiles folder, a configured crash logs folder, the Workshop addons folder (`ENFUSION_WORKSHOP_PATH`), or the server download, extract, mission server or captures folder (`server-downloads`, `scratch/extract`, `mission-server` and `captures` under `~/.enfusion-mcp`). Those folders are also compared by their real paths. A folder that cannot be listed or a path that cannot be resolved refuses the file; nothing is read from a refused file. Every folder above the file is listed at each load, so a file below a folder with very many entries loads slowly.

### Control entries

The same file may hold `controls`, at most 100 entries. They shape only the verdicts `wb_controls` shows. Acting on controls is turned off in this version, and `matched` means one exact entry names the control, not that acting is safe.

```json
{
  "version": 2,
  "controls": [
    {
      "id": "grid-toggle",
      "window": { "className": "<class from wb_controls>", "title": "<exact title>" },
      "path": [
        { "type": "ToolBar", "name": "<exact name>", "automationId": "<exact id>" },
        { "type": "CheckBox", "name": "<exact name>", "automationId": "<exact id>" }
      ],
      "action": "toggle"
    }
  ]
}
```

| Key | Meaning |
|---|---|
| `controls[].id` | Required. Lower case letters, digits and hyphens, at most 64; not used twice in `entries` or `controls`, and not a built-in id |
| `controls[].window` | Required. `className` and `title`, each exactly, 1 to 300 UTF-16 code units |
| `controls[].path` | Required. 1 to 25 steps from the window's root (root not included), each with `type`, `name` and `automationId`. `type` and the last step's `name`: 1 to 300; other names and every `automationId`: 0 to 300 |
| `controls[].action` | Required. `invoke`, `toggle`, `set_text`, `expand`, `collapse`, `select` or `menu` |

Every key is required, and matching is exact: no case folding, trimming or normalisation. Modes never widen controls: `confirm` and `open` are the same, and neither gives anything without an exact entry; `strict` denies every control.

These reasons, after `ENFUSION_DIALOG_POLICY <file>: `, make the whole file bad, so every control and dialog verdict is `denied`:

- `controls.<n>: "<key>" is not allowed: a control entry names its window, path and action exactly` (for a step, the prefix is `controls.<n>.path.<k>`)
- `controls.<n>: an entry needs "id", "window" (with "className" and "title"), "path" and "action"`
- `controls.<n>.path: must hold 1 to 25 steps`
- `controls.<n>: "<key>" must be 1 to 300 characters` (for a step, the prefix is `controls.<n>.path.<k>`; a name that is not the last step's, and any `automationId`: `0 to 300`)
- `controls.<n>.path: a title bar control cannot be named`
- `controls.<n>.action: must be one of invoke, toggle, set_text, expand, collapse, select, menu`
- `controls: at most 100 entries`
- `auto names "<id>", a control entry; only dialog entries can be answered by the watcher`
- `controls.<n>.<key>: not well-formed text` (any string at any depth of `controls` with a lone surrogate or U+FFFD; the path names it, for example `controls.0.path.1.name`)
- `the policy file lies inside an addon or a project folder (<dir>); keep it outside them`
- `the policy file's location could not be checked (<why>); it is refused`
- `entry id "<id>" is used twice or is a built-in id`

A missing step key or a value of the wrong type gives the schema's message with the same indexed prefix.

Limits that are accepted for control verdicts: (1) No Editor window pair is recorded in this version, so every verdict on an owned Workbench is `denied`: `matched`, `no documented route` and `unknown (tree cut)` do not appear yet. (2) Nothing acts. No help text, field value or selection is read; the one state shown is a check box's. (3) `menu` has no documented route. (4) A window's tree is read to 25 levels and 2,000 nodes; what lies beyond is not listed, and a cut read gives no ids and nothing `matched`. (5) Look-alike letters outside the folding (such as dotless i, barred l or digits for letters) are not caught by the word rules. (6) Another UI language or a changing title matches no entry. (7) A verdict is what the reads of that one call showed, not a guarantee about the window afterwards.

## Shared HTTP mode

Opt-in: one server process that several MCP clients use at once, over Streamable HTTP. Start it with
`ENFUSION_HTTP_PORT` set; the other settings are read from that process's environment and config files, not from the
clients'.

- URL: `http://127.0.0.1:<port>/mcp`, or `/mcp/<name>` with [profiles](#profiles). The server listens on `127.0.0.1` only.
- Token: the first start writes `~/.enfusion-mcp/http-token`; later starts reuse it. Every request sends
  `Authorization: Bearer <token>`. A file that does not hold a token refuses to start; delete it to get a new one.
- Each client session has its own server instance and settings, so a `defaultMod` set by `wb_launch` stays in that
  session. The API index is loaded once.
- Limits: 32 sessions, a request body of 4 MiB. A session with no request for 30 minutes and no open stream is closed.

For the client recipes below, set `ENFUSION_MCP_BEARER_TOKEN` in the shell that starts
the client. For example, in PowerShell, when the host runs under the same user:

```powershell
$env:ENFUSION_MCP_BEARER_TOKEN = (Get-Content -Raw "$HOME/.enfusion-mcp/http-token").Trim()
```

### Claude Code

Put this in the project root's `.mcp.json`. Replace `<port>` with the running server's port
(and use `/mcp/<name>` if the server uses profiles):

```json
{
  "mcpServers": {
    "enfusion-mcp": {
      "type": "http",
      "url": "http://127.0.0.1:<port>/mcp",
      "headers": { "Authorization": "Bearer ${ENFUSION_MCP_BEARER_TOKEN}" }
    }
  }
}
```

Claude Code expands `${ENFUSION_MCP_BEARER_TOKEN}` from its inherited environment. The
shared project file holds no secret. Approve the project MCP entry when prompted.

The CLI also accepts a literal header. This example is for a placeholder only: do not
put a real bearer on the command line, where it can appear in shell history, process
arguments and saved client configuration. Use the project JSON above for a real token.

```sh
claude mcp add --transport http enfusion-mcp 'http://127.0.0.1:<port>/mcp' --header 'Authorization: Bearer <token>'
```

The default scope is `local` (private to this project). `--scope project` writes to
`.mcp.json`; `--scope user` makes the entry available across projects. From the project
directory, run `claude mcp list` to check connection status, then ask Claude Code to
look up `IEntity` with the read-only `api_search` tool.

### Codex

Register the endpoint with:

```sh
codex mcp add enfusion-mcp --url 'http://127.0.0.1:<port>/mcp' --bearer-token-env-var ENFUSION_MCP_BEARER_TOKEN
```

Or add the same entry to `~/.codex/config.toml` (`$CODEX_HOME/config.toml` if set):

```toml
[mcp_servers.enfusion-mcp]
url = "http://127.0.0.1:<port>/mcp"
bearer_token_env_var = "ENFUSION_MCP_BEARER_TOKEN"
```

`codex mcp list` checks registration, not connectivity. Start Codex in your project
and ask it to look up `IEntity` with `api_search`. Approve that read-only call if
prompted and check that the tool returns the class.

If the host returns HTTP 401, check that the client inherited the token for that
endpoint. An enabled or registered entry does not mean the token was accepted.

### Profiles

Profiles give the sessions of one HTTP server their own project and lane. Set `ENFUSION_PROFILES_FILE`
to a UTF-8 JSON object keyed by profile name:

```json
{
  "mymod": {
    "lane": "W2",
    "projectPath": "D:\\example\\addons",
    "defaultMod": "ExampleAddon",
    "protectedAddons": ["ExampleLibrary"],
    "writeRoots": ["D:\\example\\addons"],
    "scriptAuth": "rules",
    "coalitionTools": false
  },
  "review": { "lane": "W1", "writeRoots": ["D:\\example\\scratch"] }
}
```

| Key | Value |
|---|---|
| `lane` | Required. `W1` to `W9`. Sets the lane, the NET API port and the lane's exe from `ENFUSION_LANES_FILE`; `W1` with no entry is port 5775 |
| `projectPath` | An absolute folder. On Windows it starts with a drive letter (`D:\...` or `D:/...`): a path rooted on the current drive (`\x`, `/x`), a drive-relative one (`D:x`), a network share and a device path are refused |
| `defaultMod` | A non-empty string |
| `protectedAddons` | An array of non-empty strings. It replaces the host's list, it does not add to it |
| `writeRoots` | An array of absolute folders, by the same rule as `projectPath`. A non-empty list enables the create-only file writers for offline addons inside these folders, including menu and Conflict scenario batches; the lane gate still applies. `wb_launch` needs a project inside one of these folders. An empty or omitted list refuses launch and excludes the writers; there is no fallback to `projectPath`. |
| `scriptAuth` | `rules`, `all` or `off`. A profile-mode watcher does not answer Script Authorization dialogs. |
| `coalitionTools` | `true` or `false` |

- A name is 1 to 32 characters of `a` to `z`, `0` to `9`, `_` and `-`, starting with a letter or digit.
- The server also refuses to start when the file is not valid UTF-8, is not a JSON object, repeats a key, has no
  profiles, has any other key or a value of the wrong type or shape, or names a lane with no port.
- In HTTP mode, log lines written before the server listens are held back. When the start fails (profiles file, lanes
  file, other settings, token file, port) they are dropped: the refusal is the only line on stderr. After a good start
  they are written in order.
- When the config does not load (profiles file, lane or lanes file), the server serves no tools: it answers each
  request with the refusal as an MCP error. The refusal is fixed text: it lists which lane, lanes file, port and
  profiles variables are set and how to run with one Workbench, with no value, file path or file content from the
  settings. In HTTP mode it does that on every `/mcp`
  path, after the Host, Origin and token checks, until it is stopped. A bad `ENFUSION_HTTP_PORT`, a token file or a
  port that is not available still exits with code 1 and nothing listens. In stdio mode the process exits with code 1
  once the client closes it. See [Workbench lane refusals](KNOWN-ISSUES.md#workbench-lane-refusals).
- A client uses `http://127.0.0.1:<port>/mcp/<name>`. With a profiles file, `/mcp` alone and an unknown name are
  refused; without one, `/mcp/<name>` is.
- A profile's keys win over the server's environment and config files; a key the profile leaves out keeps their
  value. The port comes from the profile's lane, never from `ENFUSION_WORKBENCH_PORT`.
- Paths derived from the server's own settings (`gamePath`, `extractedPath`) stay the host's, also with another
  `projectPath`.
- The most a profile session can list is `wb_launch`, `wb_close` and the read tools marked in [Profile sessions](TOOLS.md#profile-sessions),
  including `wb_diagnose`, plus eight create-only writers with explicit write roots. `ENFUSION_TOOLSET` and `ENFUSION_TOOLS` can only narrow that list. Under a profile,
  `wb_diagnose` reads files and pings the NET API endpoint only. It does not run process probes. Use stdio for
  those probes or to install handlers.
- `wb_close` chooses the proof by the same rule as `wb_launch`. If the server supplied the launch proof and it has not changed, omit `grant`; otherwise pass the original proof if the server setting allows it. The W1 profile, lane and selected proof must match the launch record.

## NET API port and lanes

For one stock Workbench, leave `ENFUSION_WORKBENCH_LANE` and `ENFUSION_LANES_FILE` unset. For stock plus three already configured copies, keep the stock MCP server on 5775 and add separate stdio servers for W2, W3 and W4. Set `ENFUSION_WORKBENCH_LANE` to a different lane for each server and give them the same absolute `ENFUSION_LANES_FILE`. Each entry's `exe` is the copy's full path, `netApiPort` is its own listening port, and the optional `identity` names its existing registry key under `HKCU\Software\Bohemia Interactive`. Restart the MCP clients after changing their configuration. Run `wb_diagnose` on each to check which copy and port it selected. For a single-Workbench HTTP profile, use `"lane": "W1"` with no lanes file.

### Set up fresh Workbench copies

On Windows, run the script from a clone of this repository in 64-bit PowerShell. The script checks the stock Tools executable against an exact SHA-256, modifies the identity in a separate copy, and configures that copy's new key in HKCU. Keep the modified binary separate from the Steam install. If the hash is unsupported, look for a release supporting that exact Tools build. The script does not download a binary or search for substitute patch sites.

This example assumes a clone in `$HOME\enfusion-mcp-SyykoNT`, a new parent folder for the copies, and an existing user-owned `addon.gproj`. Set the two folder paths and project name for your installation before running it. Close copies and free the requested ports beforehand. Use `-ToolsPath` for a non-default Tools install and `-GamePath` when the game is not installed next to Tools.

```powershell
$setup = Join-Path $HOME 'enfusion-mcp-SyykoNT\scripts\new-workbench-lane.ps1'
$root = Join-Path $HOME 'Workbench-lanes'
$projects = Join-Path $HOME 'Workbench-projects'
New-Item -ItemType Directory -Path $root -ErrorAction Stop
$stock = "${env:ProgramFiles(x86)}\Steam\steamapps\common\Arma Reforger Tools\Workbench\ArmaReforgerWorkbenchSteamDiag.exe"
$seed = @{ W1 = @{ exe = $stock; netApiPort = 5775 } } | ConvertTo-Json
New-Item -ItemType File -Path "$root\lanes.json" -Value $seed -ErrorAction Stop
$project = @{ Gproj = (Join-Path $projects 'MyAddon\addon.gproj'); AddonsDir = $projects }
& $setup @project -Lane 2 -Destination "$root\W2" -LanesFile "$root\lanes.json"
& $setup @project -Lane 3 -Destination "$root\W3" -LanesFile "$root\lanes-with-W2.json"
& $setup @project -Lane 4 -Destination "$root\W4" -LanesFile "$root\lanes-with-W2-with-W3.json"
```

Proceed to the next setup command only after the previous one reports verification. Each command reads the last file and writes a new sibling, leaving its input untouched. Set `ENFUSION_LANES_FILE` in the W2, W3 and W4 stdio blocks to the final path, `lanes-with-W2-with-W3-with-W4.json` in this example. Each block keeps its own `ENFUSION_WORKBENCH_LANE`. Keep the stock W1 server separate, without lane settings. When `-LanesFile` names a missing file, the script creates it; when omitted, the script prints the lane entry and a stdio block. Merge the printed entry yourself and replace the placeholder in the block.

Setup starts the new copy on a hidden desktop and closes only its own bootstrap process after checking the NET API reply. A launch without a project has not been verified. For normal use, restart the MCP clients, select each lane, and call `wb_launch` with your addon's `.gproj` and current handlers. Use `wb_diagnose` to check the selected executable and port. The script refuses existing destinations and identities, busy ports, and invalid or conflicting lanes JSON. A generated-file collision also refuses. If setup reports retained outputs, inspect them before trying again. The script has no repair, rebuild or remove mode.

A trusted local PowerShell orchestrator may pass `-BootstrapObserver <ScriptBlock>`. Setup calls it synchronously with one `Suspended` record before each child starts running and one `ListenerVerified` record after verifying that child's affirmative reply and owned TCP connection. Both records include the attempt number, PID, raw UTC creation FILETIME (decimal string), absolute image path, verified SHA-256 and private desktop name. The second also includes `LocalAddress`, `LocalPort`, `PeerAddress` and `PeerPort` from the listener's perspective. Return exactly one Boolean `$true` and no errors to acknowledge each record. Keep the callback short: the listener deadline still applies. This callback runs trusted local code; it does not grant launch authority or receive handles or sockets.

#### Existing copies after a Tools update

Setup is fresh-only. To replace an old copy, match the lane's executable path and registry identity to your records, stop only that lane, and confirm it has exited. Inspect the lane folder and its identity under `HKCU\Software\Bohemia Interactive`. Preserve foreign or uncertain contents. Only if both locations are clearly yours and contain only that lane's data, you can manually remove just that lane folder and identity. Otherwise leave them in place and select a new lane number, destination and free port. Leave Steam and stock W1 untouched. Rerun fresh setup with a supported stock hash and point the client at the resulting lanes file.

#### Optional exact-build notice

For a local Windows stdio server, set `ENFUSION_UPDATE_CHECK` to `1` in the server's `env` block, restart the client, then call `env_check`. Remove the setting and restart to disable it. The diagnostic hashes the configured stock executable and makes one HTTPS GET to `https://registry.npmjs.org/enfusion-mcp-syykont/latest`. It sends no local paths, hashes, lane data or credentials. HTTP mode and profiles never run this check.

A notice means that the latest npm manifest names a newer stable package and lists the exact SHA-256 measured locally. Silence does not mean you are up to date or that your build is supported. The notice does not check existing lane copies, change which hashes setup accepts, or download or install anything.

### Port selection and tool limits

On Windows, game and server starts reserve TCP port 45963 on 127.0.0.1 until the launch record is written. If the port stays busy for 30 seconds, nothing starts. Starts refuse destinations in use by a running instance; on W2 to W9, stops and mission joins use this lane's exact launch records and game launches do not prune shared profiles. Game and server launches never start a background watcher, on any lane. Workbench watcher settings still apply to Workbench only.

The first of these that applies sets the port:

1. `ENFUSION_WORKBENCH_PORT` (1 to 65535). With no lane set, the number at the start of the value is used and a value
   without one is ignored. With a lane set, a value that is not wholly a port number is ignored with a warning.
2. With a lane set: `netApiPort` of the lane's entry in the lanes file.
3. Lane `W1` with no entry: `5775`.
4. `workbenchPort` in a config file.
5. A `.wb-port` file holding the port number, in the project path or else the nearest parent folder that has one.
   If that file does not hold a port, a warning is logged and the default is used.
6. `5775`.

The lane entry's `exe` is recorded as the lane's Workbench exe; `W1` with no entry keeps the stock exe.
`wb_diagnose` shows the lane and where the port came from.
On a lane other than `W1` (`W2` to `W9`) `wb_launch` with current handlers and the tools marked `lifted: net only` under [Profile sessions](TOOLS.md#profile-sessions) act on this lane's own Workbench only: reload, play, stop, world opens, entity, layer and other edits made over the NET API, each call held to the one run it started with (see [Safety notes](SAFETY.md)). `runtime_inspect` and `runtime_call` use their own verified connection and run-specific token. `wb_entity_modify` array writes also refuse on these lanes. File-writing actions are unavailable: `wb_save`, `wb_execute_action`, `game_duplicate`, `wb_entity_duplicate`, `wb_prefabs` `createTemplate`, `createChild`, `setValue`, `addArrayItem`, `removeArrayItem`, `setArray` and `save`, `wb_resources` `register`, `rebuild` and `createWorld`, and the tuning server's write refuse, with nothing sent or written. Every `acting` and unclassified tool refuses there too, every action of it included, as do `wb_handlers` install and remove and `.gproj` opens, and the automatic watcher with its recovery and dialog presses stays off. `wb_close` requires `save=false` on these lanes; see [Safety notes](SAFETY.md).
In `ENFUSION_LANES_FILE`, W2 to W9 entries accept an optional `logsDir`: a dedicated local directory containing a `.emcp-lane` file with the text `<lane> logsDir` (for example `W2 logsDir`). Workbench creates a `logs_YYYY-MM-DD_HH-mm-ss` subfolder for each launch; old runs are kept.
`log_sessions` and `addon_deps` inspect the lane's direct dated sessions, and stdio can explicitly select a session or log there. They do not fall back to the shared root if the configured directory or its log evidence is unavailable. Automatic Workbench reads and watches, `script_errors` history and PR draft testing notes use run evidence, not the newest folder. With no `logsDir`, Workbench still uses the shared profile's `logs` folder and automatic start-time matches there remain best effort.
`wb_controls` is a read tool and runs on every lane; `wb_control_action` is an acting tool, refused on a lane other than `W1` (and it refuses every action anyway).

The COALITION tools also read `ENFUSION_PYTHON`; see [COALITION missions](COALITION.md).
