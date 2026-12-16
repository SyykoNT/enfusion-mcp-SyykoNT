# Known issues and limitations

State at 0.17.0 on Arma Reforger 1.9.0.42. An entry that names an older game version was last checked on that version.

## Known issues

### Hand-started Workbench

To open a world at launch, pass `-wbModule=WorldEditor -run -load "<world>.ent"` along with your usual project arguments. Without `-run`, the World Editor module is not started. `wb_launch` already adds `-run` when given a `worldPath`.

On local Windows outside HTTP profiles, the MCP skips custom requests when it can identify the Workbench serving the NET API socket and its loose startup project lacks the standard bundle in `Scripts/WorkbenchGame/EnfusionMCP`. HTTP profile sessions do not check for missing handlers yet. Other Workbench scripts and ordinary dependency declarations do not change the check. Built-in requests are not blocked. Listing a folder in `-addonsDir` does not load all of its addons.

The check does not verify runtime registration. A loose startup project can lack the standard bundle even if a dependency or a nonstandard layout supplies handlers at runtime. The MCP reports the startup project and why it withheld the request; it does not search dependency directories or recognize relocated handlers as bundle evidence. When it cannot identify or inspect the loose startup project, for example on a remote host or with a packed project, the check does not block custom requests. It does not track a project switch that leaves the startup identity unchanged or follow disk changes for that run. A successful reply confirms only the custom handler that answered.

### Workbench lane refusals

A Workbench started by a service in session 0 is not detected as running. If the MCP itself runs in session 0, every process whose image cannot be read blocks `wb_launch`.

With one Workbench, unset `ENFUSION_WORKBENCH_LANE` and `ENFUSION_LANES_FILE`. Check the remaining port settings in order: `ENFUSION_WORKBENCH_PORT`, `workbenchPort` in the config file, then `.wb-port` in the project folder or its nearest parent with that file. Clear overrides that point to the other Workbench. With no override, the port is 5775. For an HTTP profile, set `"lane": "W1"` with no lanes file. Restart the MCP after changing its settings.

Use the same route for any startup error involving `ENFUSION_WORKBENCH_LANE`, `ENFUSION_LANES_FILE` or a lane profile.

A startup error is not a tool reply: no tool is registered. The text is the error the MCP client gets for its
connection request, and the server writes it to stderr as one line. Look in your client's connection status or its log
for this server. The text is fixed. It lists which of `ENFUSION_WORKBENCH_LANE`, `ENFUSION_LANES_FILE`,
`ENFUSION_WORKBENCH_PORT` and `ENFUSION_PROFILES_FILE` are set in the server's environment, repeats no value, file path
or file content from your settings, and does not say which setting is wrong or why. Any other error that stops the
config from loading gets the same text.

With lane `W2`, no port and no other of these variables set, it reads:

`The server's config could not be loaded: a lane, lanes file, port or profile setting was refused. Set in the environment: ENFUSION_WORKBENCH_LANE. For one Workbench, remove ENFUSION_WORKBENCH_LANE, ENFUSION_LANES_FILE and ENFUSION_WORKBENCH_PORT from this server's settings, give every profile "lane": "W1" with no lanes file or unset ENFUSION_PROFILES_FILE, then restart the MCP.`

Use the single-Workbench settings above. To keep the lane or the profile, check these:

- `ENFUSION_WORKBENCH_LANE` is `W1` to `W9`.
- A lane other than `W1` has a port: `ENFUSION_WORKBENCH_PORT`, or its entry in the `ENFUSION_LANES_FILE`. A profile
  ignores `ENFUSION_WORKBENCH_PORT`.
- The lanes file is UTF-8 JSON keyed by lane name, with the keys described under
  [NET API port and lanes](CONFIGURATION.md#net-api-port-and-lanes).
- The profiles file follows the rules under [Profiles](CONFIGURATION.md#profiles).

In shared HTTP mode the settings are also read for each new session. If they stop loading after a good start, the new
session gets `Internal server error` and the server writes `HTTP request failed:` and the same text to stderr.

Replies from a server that did start, with lane `W2` as the example:

- `Lane W2 has no exe named: add a W2 entry with exe (the full path of its Workbench exe) and netApiPort to the lanes file (ENFUSION_LANES_FILE). A lane needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds.` Point `ENFUSION_LANES_FILE` at the new file the script prints, use an existing configured copy, or use stock Workbench and single-Workbench settings. The same route applies to `the lanes file has no exe for lane W2`, `the lane exe is not an existing file by full path`, `another lane uses the same exe` and `the W1 exe in the lanes file is not the stock Workbench`. If the stock exe is missing, check the Arma Reforger Tools install with `env_check`.
- `A lane copy needs a separately identified Workbench. Use the bundled new-workbench-lane.ps1 for fresh copies of supported builds. For one Workbench, remove ENFUSION_WORKBENCH_LANE and ENFUSION_WORKBENCH_PORT from this server's settings.` Setup cannot rebuild or remove existing copies. See [existing copies after a Tools update](CONFIGURATION.md#existing-copies-after-a-tools-update). If `wb_launch` says `on this lane wb_launch writes nothing`, use `wb_handlers install` from W1 while no other Workbench has the addon open. The [lane tool limits](CONFIGURATION.md#net-api-port-and-lanes) cover which calls can act on an owned copy.
- `wb_close` on lane copies requires `save=false` and refuses a world that fails the clean-world checks. With `force=true` it closes a run this MCP started and still owns even when the same world shows unsaved changes, and discards them. Switching lanes does not transfer ownership.
- If this MCP cannot read the World Editor window title on a lane copy, `wb_close` with `save=false` cannot tell whether the world is clean. It reads titles on the desktop named in the launch record. If the record names no desktop or the title cannot be read, it reports that the world state is unknown and sends no save or exit request. Close it in Workbench.

For any other reply that names this MCP's lane or says `this lane`, use the same single-Workbench settings above.

### Other issues

- If a `.pak` file is damaged or only partly downloaded, most tools treat it as empty and do not say so: a file in it
  shows as not found, and `resource_resolve` can return base game values because the addon's override is missing. Only
  `pak_search_text` names the file. Repair or download the addon again.
Open bugs you can hit today, with what to do where a way is known.

- Off Windows, two simultaneous first HTTP starts can cause one to reject an incomplete `http-token` in the MCP data folder. Windows is not affected.
- With the exclusive writer, a failed write, single or multi-file, leaves the files and folders it created, including over stdio. The reply lists matching files by path, size, SHA-256 and write time, and matching folders by path and write time. Check their identities before manual cleanup. If the native helper loses its reply, the destination's identity is unknown.
- `animation_graph`, `config_override`, `economy` and `prefab` can edit or replace existing files, so they are not available in profile sessions. Use stdio to run them.
- A dedicated server started with `-addons` naming a mod that is in no addon folder and no cache still stops at a
  "Missing Addon" dialog, even with `-noThrow`; a client and a Workbench do the same. A start by this MCP ends that
  process and names the addon. For a process that something else started, replies name the open dialog first, and you
  have to answer it or end the process yourself.
- The check for open dialogs sees only windows on this MCP's own desktop and on the private desktops it made itself, not
  those of another Windows session. When the check fails or takes longer than its limit, the reply says nothing about it.
- `-noThrow` on a game client was checked once on 1.9.0.37: the script exception was logged and no exception window
  showed in 125 s, but no client without `-noThrow` was run to compare.
  Use status and the original run logs for script and crash diagnostics. If a game client must be stopped, use `game stop` for a client started by this session.
- `mission_server` on a COALITION (CRF) mission: a bare server sees only the folders in `addonsDirs`, so the mission's
  Workshop dependencies have to be in them. In the check on 2026-11-10 the server exited at start because CRF and
  COALITION-Lobby need Workshop addons no listed folder held.
- On 1.9.0.42 the game accepts one client per Steam account on one PC: a second `mission_server` peer passes
  authentication and is then dropped by the server as a duplicate player identity (`Kicked from game. group=6 reason=2`).
  `start` and `join` warn before such a peer starts, stop only the dropped peer and name it; `start` keeps the peers that
  joined, and `status` shows how many the last start lost this way. No way round it is known on one account.
- The unsaved-world check reads the World Editor window title, so it runs only against a local Workbench on Windows;
  where it cannot check, the call goes ahead with a warning.
- On lane copies (W2 to W9) the handlers are installed and updated from W1 in this build.
- With `ENFUSION_WORKBENCH_DESKTOP=hidden` in an ordinary session (no booked-lane variables), the dialog watcher and
  `wb_dialogs` read the default desktop, not the private desktop of that Workbench run. A Script Authorization or other
  dialog there is not answered by the watcher, and `wb_dialogs` can report that no dialog is open. Leave the variable
  unset when you need the watcher, or check that run's windows with `wb_diagnose`.
- `wb_launch` never refreshes handler scripts in a protected addon such as a framework clone, so stale ones there are
  only reported (by `wb_connect` and `wb_launch`), and a Workbench you start yourself gets no check at launch. Refresh
  them with `wb_handlers install` (with the owner's OK) and restart Workbench.
- `wb_entity_modify` `setProperty` stores any name for an enum property on 1.9.0.37, also one that is not in the
  property's list. The handler's enum check (`a3a5db1`) did not fire in a live test.
- Array edits: an object array item that comes from an ancestor prefab cannot be removed (the removal would not persist; edit that prefab), strings that contain a comma and empty strings cannot be written (including JSON escapes that decode to a comma), floats are stored with about 4 significant digits (undo can restore a rounded value), and prefab array edits need a world open in World Editor. An integer array whose declared element type script reflection cannot tell (for one, on a native component) takes only 0 and 1. An object array with a member that holds a value the handler cannot read cannot get items added or removed.
- On W2 to W9, `wb_entity_modify` and `wb_prefabs` refuse array writes before sending to Workbench. An owned lane does not lift this restriction.
- `wb_script_editor` `getCurrentFile` and `getLine` return empty text on 1.9 after `openFile`, while
  `getLinesCount`, `insertLine` and `removeLine` work. Read the file with `project read`.
- `wb_entity_select` with `select` clears the current selection and only locates the entity; it does not select it.
  Select the entity in Workbench by hand.
- A dedicated server started on a scenario made by `scenario_create_conflict` has not been re-checked since the
  template was updated for 1.9.0.37. If it fails to start, run `mission_server status` for a run that `mission_server`
  started, or `server status` for one that `server start` started: the reply gives the run's log location and any
  script exception or `crash.log` from that run.

## Known limitations

- `wb_reload` sends Workbench's built-in `ReloadScripts` call. Its Ok does not prove the scripts were recompiled: look for a
  new "Reloading game scripts took" line in Workbench's `console.log`. On the diag build (tested on 1.9.0.37) each reload raised the "Resources are leaking!"
  assert, which waits for Ignore; an attached `wb_watch` presses it. The plugin reload (`target` `plugins` or `both`) tries
  one Workbench menu action, Plugins > Reload; on 1.9.0.37 it returned false, so the tool says "not confirmed". Saving a `.c`
  file of the loaded project also makes Workbench reload game scripts. `mod compile` refuses while a Workbench is open
  (`force=true` runs it anyway).
- Workbenches started in the same second share one `console.log` and overwrite each other's lines (seen on 1.9.0.42).
  Of two runs with the same arguments, a healthy one can then be ended as failed because of the other's errors. To prevent this, start Workbenches at least 1 s apart. If another running Workbench started in the same second as the log
  folder or the second before, `wb_reload` and `wb_play` with `reload: true` report `Not confirmed` because the log may be
  shared, even if their logs differ. A Workbench that already exited cannot be seen.
- `wb_play`'s stale-script warning reads compile times from `console.log`. A clock shift that leaves no visible step in the
  log is not detected. A Workbench that shared the log (started in the same second) and exited before the request can make the
  check compare against its compile. A change to the `Scripts` folder that is reversed before the final recheck is not seen.
- `mission_server`: when a peer start fails, when the peers do not all join in time or when a peer is dropped as a duplicate identity, `start` and `join` end nothing. The reply names the peers it started that still run, and `mission_server stop` can be asked to end them.
- With `game launch` and `server start`, a game client or server that was just started and whose launch record cannot be written, or that fails the BattlEye check or the cpuMask
  step, is not ended by the call, and neither is the server or any client (a `start` peer or a `join`) of a `mission_server` whose launch record cannot be written. An end by hand by PID acts on whoever
  holds that PID when it runs, so a PID reused after the reply would end another process. The reply gives the PID: with no launch record, a confirmed
  process must be ended by hand; after a BattlEye or cpuMask failure its record is kept, so `game stop` (or `server stop`) can be asked to end it; when it could not be confirmed as the one
  this call started the reply says so and still gives the PID (after a record failure it adds: check that the process at that PID is the one you started before you end it by hand), and no end is sent.
- A stop reads the launch record again right before each close request or end; a close request to a process this MCP holds is then addressed by PID. The folders of a record and of a profile are looked at for links before the record is written or the folder is made (a start looks again just before the record write, and `game launch` looks at the `game` folder a second time before it makes the new folder). A PID reused, or
  a link put at the folder, in the moment between that look and the act is not seen. Volume mount points and other reparse points that read as
  folders are not recognized as links.
- `server stop` of a server this MCP session started and still holds asks it to close, waits `graceSec` (default 10 seconds) and then force-ends that process alone (its child processes are not ended) when it is still the same process; the console server has ignored the close request in checks, so the force end is the usual outcome. A close request that could not be sent (a detached server has no window, so `taskkill` without `/F` fails) is followed by the same wait and the same forced end. With `force=true` it force-ends at once and sends no close request. A server of an ended MCP session is never ended by `server stop`; it is named with its PID, to be ended by hand.
- Launch records stay on disk after a stop (one small file per `game launch` in the client profiles folder); a kept record never matches a later process at the same PID. A launch record without a creation time (written before stops compared it, or when the read right after the spawn failed) is never stopped: end that process by hand. The dependency links of a `mission_server` run stay in that port's `deps` folder after a stop, until the next `start` on that port removes them; a program that deletes the MCP's folder and follows directory links would reach the Workshop cache through them.
- `prefab create` from a recipe resolves the parent's components only when `parentPrefab` is given. Without
  it, the parent's components are added a second time.
- Loading a generated config override or recipe prefab inside Workbench has not been tested yet.
- While Workbench shows a modal dialog, NET API calls time out after 10 seconds. The watchdog recognizes
  standard Windows dialog boxes, windows that disable their owner window, and other windows only by the titles "Opening world" and "Script Authorization
  Required" or a title that starts with "Validating ".
- `wb_watch` with `autoRecover` does not act yet: recovery needs a lock file entry naming the session, and no
  tool writes one. There is no tool setting that enables recovery yet.
- `wb_launch` with `unattended` passes `-noThrow`, which Bohemia documents as disabling error dialogs. It is
  untested on a GUI Workbench and on Script Authorization prompts.
- `wb_launch` with `worldPath` (a `.ent` of the opened project) adds `-wbModule=WorldEditor -run -load` and waits up to 300 s; it does not check that the world loaded (use `wb_state`), and a running Workbench does not switch worlds.
- An older copy of the MCP handler scripts in another addon Workbench loads can shadow the project's own; remove or update that copy. `wb_connect` and `wb_diagnose` warn about a differing loose copy under the default addons folder or an `-addonsDir` folder, or say that they did not check.
- `economy set` for ranks changes every faction's rank file that contains the rank.
- `resource_resolve` assumes dependencies load depth first in `Dependencies` order; the engine's real order
  among sibling dependencies is not verified yet.
- An addon inside a OneDrive or other linked folder is refused for handler install and cleanup (`wb_handlers` `install` and `remove`, `wb_cleanup`, and any handler copy `wb_launch` would have to make); move it to a local folder.

## Troubleshooting

| Problem | What to do |
|---|---|
| Workbench stops on a "Script Authorization Required" dialog | Run `wb_watch status`. In the default mode the watcher answers Yes to a script from a loaded addon on its own. A request to run a program is left open and shown with the script, the line and the command read from the script's source: answer it with `wb_watch answer` (`yes` or `no`, with a reason) or in Workbench. Set `ENFUSION_SCRIPT_AUTH=all` to press Yes to All on every request, or `off` to answer only by hand. The watcher and `wb_watch answer` press only in a Workbench whose `wb_launch` record names that run for this session's lane and profile, written by this MCP session or one that has ended; any other Workbench is only reported, so answer its dialog by hand (`ENFUSION_WB_AUTOWATCH=off` stops the automatic attach) |
| Where crash logs go | Outside profile mode, when a Workbench the server watches crashes, that run's `crash.log`, any `.mdmp` dump, `console.log`, `error.log` and `script.log` are copied to a subfolder named `<date>_<time>_<PID>` of the crash logs folder (`ENFUSION_CRASH_LOGS_DIR`; default: `Workbench Crash Logs` beside the Workbench profile folder; a setting inside the game, Tools or Workshop folders or an `ENFUSION_FORBIDDEN_DIRS` folder, or one that cannot be read, is refused and the default is used; if the default is refused too, no copy is made and `env_check` says so). The server also saves earlier crashes nobody watched: before a W1 `wb_launch` over stdio or a headless `mod` compile, pack or build, and when a non-profile watcher attaches, each finished Workbench log folder whose `crash.log` has an `Unhandled exception` entry, or that holds a dump not named `FREEZE_*`, is copied under its own `logs_<date>_<time>` name; hang-only dumps and leak asserts alone are not copied, the folder of a running Workbench is skipped, and a folder already saved is not copied again. Profile launches copy only proven crashes on W2 to W9 with configured separate logs and a holdable crash destination inside the MCP home. The default destination beside the Workbench profile is unchanged and is refused for this copy. W1, unlaned launches and lanes without separate logs still do not copy in profile mode. The profile validator opens sibling files but does not read their data, so a sibling file that opens but cannot be read does not by itself block the launch. Profile launches and watchers end no CrashReporter, and profile-mode watchers make no crash copies. Keep any evidence you need before restarting. |
| A witnessed CrashReporter from the profile's own dead run still holds the port | A profile `wb_launch` refuses. Close the reporter by hand; a stdio launch cannot end it either, because the reporter belongs to the profile's run. |
