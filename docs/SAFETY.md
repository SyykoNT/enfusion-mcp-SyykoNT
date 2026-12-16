# Safety

What the server will and will not touch, and what it does on its own.

## Writes, launches and processes

A Workbench started by a service in session 0 is not detected as running. If the MCP itself runs in session 0, every process whose image cannot be read blocks `wb_launch`.

- `world_diff` reads only the project path or Workbench guide Projects folder. It checks resolved paths, refuses Git metadata links, object alternates and unsupported local Git settings, and runs Git without optional locks, lazy fetch or replacement objects. It does not write files or contact Workbench.
- `layer_edit` previews changes without writing. Apply requires matching SHA-256 hashes and checks for Workbench conflicts, including loaded dependencies and unknown inventory. Replacements are atomic per file, not across files; after a failure, the tool restores only files that still hold the bytes it wrote and reports each file's status.
- `workshop_publish` is offline and preview-only, enabled by exactly `ENFUSION_WORKSHOP_PUBLISH=1`.
  The acting lane and profile gates apply even though no process is started. With `dryRun: false`
  and `confirm: true`, the tool refuses rather than updating; otherwise the flags default to
  `dryRun: true` and `confirm: false`. It never creates an output folder, contacts the Workshop or uploads.
  The argument shape is unverified and the project GUID only supplies a link, not proof of publication.
  Canonical paths describe the preview only; they do not authorize or check a later operation.
- `wb_launch` copies the server's handler scripts into the addon it opens (never in a
  [profile](#shared-http-mode) session), under
  `Scripts/WorkbenchGame/EnfusionMCP/`. In a git repo it first adds that folder to the repo's local
  `.git/info/exclude`, and refuses if handler files are already committed. `mod pack` and `mod build` refuse
  while they are present (`allowHandlers=true` for a local test pack). Run `wb_cleanup` before you publish, and
  keep that folder out of version control. `addon_git_guard install` adds the local pre-commit hook by default
  (`hooks` picks which; installing the commit-msg attribution stripper requires `ENFUSION_TEXT_STYLE=strict`). The pre-commit hook refuses commits of those files, their folder `.meta`,
  `resourceDatabase.rdb`, and `.c` files that start with a UTF-8 BOM.
- `wb_texture_import` requires a local Workbench this server owns and writes only the image's meta and `.edds` through Workbench in the named addon. `EMCP_WB_TextureImport` edits an existing image meta and never registers or rebuilds a resource. A direct NET API caller can use it on an existing meta without the tool's addon and lane checks.
- `wb_launch` refuses a `gprojPath` in the game or Tools install, in the game's Workshop cache or in a Workshop
  download (a folder with `ServerData.json`). Without `gprojPath` it falls back to `ENFUSION_DEFAULT_MOD` or the
  first addon in the project path, skipping those and `ENFUSION_PROTECTED_ADDONS`.
- `wb_launch` opens a protected addon (`ENFUSION_PROTECTED_ADDONS`) only when its handlers are already in place, and
  never writes into it, and warns when its handlers are stale; `wb_cleanup` keeps them.
- In any other addon `wb_launch` also replaces handler scripts that are missing or differ from this version's copy,
  and the reply names the files it replaced. `wb_connect` only reports stale handlers, in the addon of the running
  Workbench, and writes nothing. It and `wb_diagnose` also warn about differing handler scripts in another loose addon
  that Workbench loaded, from the default addons folder and its `-addonsDir` folders (never a Workshop cache), or say
  that they did not check; they write and delete nothing.
- When a Workbench already answers the NET API port, `wb_launch` names it (its PID, its project, and whether this
  server started it) and refuses when `gprojPath` names a different project: it starts, closes and writes nothing,
  and the other Workbench is left running. For the same project, or when it cannot tell the project, `wb_launch`
  reports the Workbench and goes on using it. On lanes W2 to W9 only the lane's owned Workbench is used this way;
  anything else on the port (a Workbench started by hand included) is refused by name.
- With `ENFUSION_WORKBENCH_LANE` set to `W2` to `W9` and no port for that lane, the server refuses to start rather
  than reach `W1`'s Workbench on port 5775.
- With a lane and a lanes file set, a running lane copy (any exe in that file) counts as "Workbench is open", so
  `mod` compile, pack and build refuse it like the stock exe, unless `force=true`. A lanes file that repeats a lane key refuses to start the server.
- A renamed Workbench copy is recognised only when the lanes file names its exe. Otherwise the MCP does not watch it, capture it, count it as open or sweep its crash logs.
- `wb_launch` starts only this lane's own exe (W1 or no lane: the stock one) and is busy only when this lane is: a
  Workbench of this lane that does not answer. Another lane's Workbench does not stop it, but it refuses when one has the
  same addon folder open, when one's project cannot be read, or when a handler or git exclude write would go through a
  link, a second hard link or a `.git` pointer that does not point back, or into an addon another Workbench loaded as a
  dependency.
- A Workbench is told by its image file: a configured exe (or the stock one) as it resolves now, or the exe a launch
  record names (the real file the MCP started). `wb_launch` and the file write check refuse while that cannot be
  told: a configured Workbench exe cannot be resolved, a process image that was read cannot be identified, a process that
  cannot be opened has the file name of a Workbench exe, a process opens but its image cannot be read, or a process has that name but runs another file.
  Not detected: a Workbench started by hand through an alias that was pointed elsewhere since, under a non-Workbench file name.
  Not detected either: a run in an older launch record that holds only the alias spelling, after that alias was pointed elsewhere.
  Not detected: an elevated or other-user Workbench image, which cannot be opened, under a non-Workbench file name.
- Starts on one PC go through one start lock (a named mutex held by a PowerShell helper that also does the start), at
  least 2 s apart, also after a holder or its MCP ended. The reply names the wait. A holder that ends without saying
  what it did gives "Not ready: spawn outcome unknown", and nothing is retried.
- A leftover standalone handler folder (`<projects>/EnfusionMCP`) is never deleted; the reply says it is there.
- On lanes W2 to W9 these acts are available, each bound to the lane's owned Workbench: `wb_launch` with current handlers, and the `net only` NET API
  tools (reload, play, stop, world opens, entity, layer and other edits), where one tool call takes one run of the owned
  Workbench and sends every request only to it, checked on the connected socket and against the launch record before the
  first byte. Runtime inspection and calls use their own verified connection and run-specific token. File-writing tools are refused there for now (`wb_save`, `wb_execute_action`, `game_duplicate`,
  `wb_entity_duplicate`, the writing actions of `wb_prefabs` and `wb_resources`, and the tuning server's write). `wb_entity_modify` array writes also refuse. Still
  refused too: `wb_handlers` install and remove, `wb_close` with a save, `wb_cleanup` removal, capture, dialog actions, the watcher, `.gproj` opens, game, server and
  mission_server start and stop, and file writes into an addon a running Workbench has
  open or loaded: its project and every dependency of it found in its `-addonsDir` folders. When those dependencies
  cannot all be resolved, nothing under its `-addonsDir` folders is written. For a Workbench started without
  `-addonsDir`, the addons beside its project, the addons in the projects folder and the Workbench profile's `addons`
  folder are refused too. Tools that only read stay available.
- On lane copies a pinned request refuses when reply bytes are already waiting before it is written; bytes its own Workbench sends unprompted after that check are read as the reply.
- `wb_launch` reports ready only for a ping answered over a connection that the started process itself serves, and
  starts only the exe file it checked, also when a link on its path was pointed elsewhere meanwhile. A CrashReporter is
  ended only for a dead run of the same HTTP profile (or none), through a handle with its observed creation time and
  image path; otherwise it is named and left. On lanes W2 to W9 a launch ends none; only a profile launch with separate lane logs can make an attributed crash copy.
- On lane copies wb_close sends an exit only after fresh read-only checks show no world, or the same world with a title that shows no unsaved change and no unsaved layer made by this MCP, and kills only after the same checks pass again right before the kill. With `force=true` the same world may show unsaved changes or an unsaved layer: they are discarded, and the reply says so. A title that cannot be read still refuses. A change made between the last check and the exit or kill, or one the title does not show (for example by another client of the same Workbench), is lost.
- `wb_launch` refuses to start a GUI Workbench when less than 4 GB of memory is free, before it writes or starts
  anything, and starts with a warning when less than 9 GB is free. A GUI Workbench held 4.3 to 8.9 GB on the PC
  where this was measured.
- Before any handler copy, cleanup, sweep or start, `wb_launch` on Windows refuses when the NET API setting is off or
  names another port (the NET API setting is read, never written), or when a live process other than a CrashReporter
  listens on the port over IPv4 or IPv6. It also refuses when it cannot tell: a failed port or process read, or a
  Workbench on the port whose ownership cannot be read or is ambiguous.
- Outside profile mode, it ends a CrashReporter only when a Workbench that `wb_launch` recorded on that port left it and is gone, and only
  after copying the crash logs. It ends none, and refuses, when the logs folder exists but cannot be read, a file
  cannot be copied, the copy reaches its time cap, or a log folder made since 2 s before that Workbench started was
  left out because a Workbench is running. The record alone does not show whose the reporter is (a later Workbench can
  take the same PID), so a watcher must also have seen it: while the recorded run was live and the watcher could act on
  it, the watcher writes down the reporter's PID and creation time with that run. One no watcher saw, for example
  because the Workbench exited within a few seconds of starting it, is left and named: it accounts for no listener and
  starts no crash copy, and when it holds the port the launch refuses with nothing copied or ended.
  That record must also be of this session's lane and profile, written by this
  MCP session or one that has ended, judged while the CrashReporter's handle is held; otherwise the reporter is left
  and named. It reads the CrashReporter's creation time again first and ends that PID
  alone, never its tree. From the first end request, the end requests, the exit and the free port have 10 s together;
  after that it refuses.
- A headless run (`mod compile`, `pack`, `build`) that shows a dialog other than a "Validating" progress window is
  ended (only its own process tree) and its result names the dialog. That includes Script Authorization: nobody can
  answer it in a headless run, so the run ends at once instead of at the time limit. A run whose log says that an addon
  or a dependency is missing is ended too and counts as failed. A run stopped on the diag
  "Resources are leaking" assert is ended the same way, but its result does not name it (it is judged from
  `console.log`) and it does not count as a failure.
- Outside profile mode, before a Workbench start or when a watcher attaches, the server may copy finished Workbench log
  folders that hold a real crash to the crash logs folder (see `ENFUSION_CRASH_LOGS_DIR`). It only copies: nothing is
  moved or deleted.
- `wb_handlers` is the one way to put the handlers into a protected addon. It writes only the `EMCP_*` files and
  the local `.git/info/exclude` line, and `remove` deletes only `EMCP_*` files. It refuses an addon whose handler
  files are committed, one inside an install, a Workshop cache or `ENFUSION_FORBIDDEN_DIRS`, and a protected git
  repo when git is not on `PATH`. Only run it on a protected addon when its owner agrees. Workbench registers
  handlers at start, so restart it after an install.
- The `EMCP_WB_RuntimeInspect`, `EMCP_WB_RuntimeCall` and `EMCP_WB_DiagMenu` handlers refuse without a matching token file in the
  Workbench profile, and `runtime_call` also needs an allow line for exactly that class and method (see
  [Runtime handler protocol](RUNTIME-PROTOCOL.md)).
- The tools that use them, `runtime_inspect`, `runtime_call` and `wb_diag_menu`, are off unless `ENFUSION_RUNTIME_CALLS=1` is set in
  the environment. They act only on a local Workbench this server (or an MCP that has ended) started, and make exactly
  one handler call per tool call, with no retry.
- `wb_diag_menu` uses script getters and setters for `SCR_DebugMenuID` and engine getters and setters for `EDiagMenu`. Mixing the families can crash Workbench.
- For lane runtime inspection and method calls, the session pins the launch record before writing its token. It checks the record, lane, profile, PID and exact creation time again before sending on the verified connection. A changed or ambiguous run gets no call. Start a new session for a new run.
- Among MCP-launched lane runs the handler reads only the token file for its executable and run nonce, never another run's or the legacy file. W1 keeps its existing path and checks, including acceptance of a token file left by an earlier W1 run.
- This does not isolate processes from a local user who can read the profile: they can rename a token file, replay a copied command line with its token, or hand-start a stock-named executable without a nonce to read a legacy token.
- The fixed vanilla lists determine each entry's kind. Only listed `SCR_DebugMenuID` ranges accept range operations. The optional `range` boolean cannot change the kind. Both tool and handler check that a range write takes finite decimal text before calling the setter. A matching read-back does not prove that a mod kept the original kind. For a plain entry, it does not prove registration either.
- An unregistered range reads 0 and drops writes. A registered range clamps writes to its limits. The tool reports a difference beyond its read-back tolerance and never retries. Reading 0, or setting a value within 0.0001 of zero and reading back 0, cannot establish registration.
- Some entries act on the game when set: they can cause damage, teleport an entity or save a screenshot. Check the entry name before writing.
- Ending Play does not reset the value. It remains set in edit mode and in later Plays until changed or Workbench closes.
- `runtime_call` sends only a component class and method listed in the `ENFUSION_RUNTIME_ALLOWLIST` file, and that
  class and method list is the limit of what it can run. The `addon` field of an entry is a sanity check, **not a
  security boundary**: the server only checks that the named addon's scripts declare the class. It does not prove which
  addon's code Play runs, and a `modded class` in another addon can change what an allowed method does. What an allowed
  method does (and prints) is not controlled.
- Each server session makes one random token and writes it, with the allow lines, to
  `<Workbench profile>/profile/EnfusionMCP/runtime/<token>.token`. This is the one write outside the MCP data folder and
  your write roots: the engine fixes the folder. The `profile` folder must already exist; the server creates only
  `EnfusionMCP` and `runtime`, never writes or deletes through a link below `profile`, and never overwrites a file.
  Folders are checked right before each operation, not locked: a swap in the moment between the check and the operation
  is not detected. The token is never put in a reply or a log
  line. It separates sessions; another process of the same Windows user can read or write such files.
- The server never deletes a token file after it has written it: each session leaves one file in that folder, and at
  session close or normal process exit one log line names the folder. A left file is harmless, because a token works only
  for the session that holds it, and you can remove it by hand.
- Handler writes and deletes (`wb_cleanup`, `wb_handlers` `install` and `remove`, and the handler copy of `wb_launch`)
  never go through a link. On Windows every folder from the drive root to the target is opened without delete sharing
  and refused when it is a junction, symbolic link or any other reparse point, and those folders stay open until the
  call has made its writes there. Below the drive root, every folder and file is opened, created, renamed and deleted
  relative to the folder held above it, not by its full path, so a folder turned into a junction part way gets nothing
  made in its target. So an addon below a linked folder is refused: use its real path. This holds also where there are no
  handlers, and a linked folder directly in the projects folder refuses the list and `all: true`. The projects folder and
  every folder above it are checked the same way before it is listed, also when it is empty or missing: a link or junction
  there, dangling or not, refuses and is named.
  - Off Windows the folders cannot be held, so handler files and the git exclude are not written or deleted there: the
    call is refused.
  - The git exclude to write is resolved once, checked to be the addon's own repo, and that same file is appended to.
    In a linked worktree, the repo that its `commondir` names has to hold that worktree's own git folder under
    `worktrees`; otherwise the call is refused and no exclude is written.
  - `wb_cleanup` (one addon or `all: true`) and `remove` check every addon before the first delete. A link or a folder
    that cannot be read refuses the call and nothing is deleted; `wb_cleanup` with no arguments refuses the same way
    instead of listing. A protected addon does not stop a list or `all: true`.
  - They delete only regular files named `EMCP_*.c` and `EMCP_*.c.meta`, each only while it is the file that was read.
    A hard-linked one loses only that name. Folders are kept.
  - The first line of the reply says what happened: "Cleanup Complete", "Cleanup refused" (nothing deleted),
    "Cleanup partly done" (with each confirmed delete) or "Cleanup outcome unknown" (a delete was asked for and not
    confirmed). The first failure stops the call.
  - Install checks the handler folder, every handler file, the git exclude and the fallback `.gproj` before its first
    write. Each file is written under a temporary name and renamed without replacing; a stale handler is moved aside
    only while it is the file whose bytes were compared. A file held inside a folder while it is written keeps that folder from
    being turned into a junction. When the install of `wb_launch` fails it takes back what it wrote and says so, or
    names what it could not take back; `wb_handlers install` keeps what it wrote and names it. A write cut off part way
    (the helper process ends) can leave a `.emcp-tmp-*` or `.emcp-old-*` file in the folder.
  - Cloud folders (OneDrive "Files On-Demand") mark folders as reparse points, so an addon inside one is refused too.
- Only `wb_launch` starts Workbench. `wb_cleanup`, `wb_diagnose` and `wb_knowledge` work without it, and
  `wb_close` does not send an exit. Every other `wb_*` tool returns an error when Workbench is not
  running. Tools that need edit or play mode read the mode right before they act, and a refusal names the mode
  they saw.
- Workbench started by `wb_launch`, and headless runs (`mod compile`, `mod pack`, `mod build`), report to Steam as
  Arma Reforger Tools (app 1874910).
- Tools that act on a Workbench's process act only on an owned one: `wb_launch` records its PID and exact start time,
  the record stays valid after the MCP that wrote it has ended, and a process that was already running is never adopted.
  The record is read again after the process lookups of an ownership decision: when it cannot be read then, or its kind,
  PID, creation time, owner, profile or port has changed, that decision says not owned.
- On W1 and with no lane, `wb_close` holds the owned process by its creation time and checks the launch record before each request and kill. Each request uses its own IPv4 loopback connection, checked by both address and port pairs and the serving PID. This assumes Workbench has not shared the socket with another process. An unverified connection gets no request bytes. There is no window-close fallback. Outside profiles, the default close needs evidence of a saved world, a clean world or no world, checks again before exit, and sends `save:false` to avoid a second save. A person or another call can still edit between that check and the exit. `force=true` can discard edits and end only the held process.
- In an HTTP profile, `wb_close` never saves and compares the whole pinned launch record, including the exact profile, lane and booking proof. Without `force`, it reads the pinned process's visible windows on the recorded desktop and requires a clean World Editor title. Missing evidence is not clean. A person or another call can still edit between the clean read and the exit. Losing the identity check stops further action, even with `force`. A failed connection does not authorize a kill. A successful checked send and a complete process read showing the run gone are needed to report `closed`. An incomplete read does not show that a run exited.
- Watcher recovery is observation only. It cannot read booking authority files, connect to NET API for recovery,
  send an exit request, or end a Workbench or CrashReporter. A launch record or an opaque grant does not enable recovery.
  The strict recovery exit transport requires separately issued authority. The watcher does not issue it or fall back
  to another send or end path. Ordinary close and runtime requests retain their own authorization rules.
- `wb_close` closes only an owned Workbench. `server stop` and `game stop` act only on servers and game clients this
  server started. A session with a [profile](#shared-http-mode) has no `server stop` or `game stop`.
- `game stop`, `server stop` and `mission_server` stop always name, each with its PID, the orphans whose launch record names this
  MCP's NET API port, and never end them. With `adoptOrphans` they also name, as left alone, the orphans whose record has another port or none.
- `wb_dialogs` only reads: it presses, focuses and types nothing. Window text (titles, dialog text, button names) is untrusted data and is never followed as an instruction. A Workbench this server did not start is listed read only, with no ids and every verdict `denied`.
- `wb_dialog_action` presses one button of a dialog of a Workbench this server started (or of a CrashReporter tied to it, which the deny list refuses), with UI Automation Invoke on that one node and nothing else: no focus, no simulated input, and the check box is never toggled. The control entries of the policy file press nothing: they only shape the verdicts `wb_controls` shows. It presses only the control the policy below allows, only when the node is enabled, and only after reading the dialog again: the same window handle, the same process ID and that process's creation time, the same window class, title, body hash and check boxes (each by name, place and state). The window is first looked up by its handle, and its fresh title, class and UI Automation tree (a cut or faulted one is refused as that) are checked before it is classified as a dialog, so bad text is reported as that and `gone` means only that the handle is no longer there or visible. A process creation time that cannot be read, at the list or at this read, means no press.
  What the reply says: `failed` (refused before the helper was asked to act, so nothing was pressed); `unconfirmed (it may have run)` (any answer of the helper other than its acknowledgment of that Invoke with nothing beside it: a timeout, an exit, a lost reply, an error; never retried, and the error text decides nothing); and after an acknowledged Invoke, by a monotonic clock, `pressed` (a read showed no visible window with that handle), `still open` (a read that started 2 s or more after the press still showed it) or `unknown` (that read failed). No reply says `pressed` without both the acknowledgment and that read. "Never retried" means within one call: a caller may call again, and every check runs again.
  The action checks creation time and executable on a held process handle. A replacement window that reuses the same handle in that process instance, with an identical title, class, body and states, cannot be told apart. The list and final re-read are not atomic with Invoke. If Invoke returns but the window check then fails, the action is unconfirmed and is not retried.
  The only built-in answers are the three of the recorded register resource prompt (rule 5), and none of them loses work: `as Model` and `as Animation` need the check box read `off` at the list (held in the id) and again at the re-read. There is no built-in answer for the save prompt or the leak assert, and no built-in answer comes from wording or from the mode: a one-button box is answered only by an exact entry. Reload `Yes` and save `No` discard unsaved work, so they are never built in; a caller who wants one writes the exact file entry, which works only on a matchable box (limit 2 below).
  Only an exact entry makes a verdict `allowed`: no wording, mode or structure does it alone. Terms: a read is a UI Automation tree that is available, not truncated, all well-formed text with no type, name or class missing, with a window title and window-list text that were read completely and a window title that equals the tree's root name; anything else is unread. The window helper sends every string as its exact UTF-16 code units, and reads a window title into a buffer sized from its length; a read that fills that buffer is retried once and then counts as possibly cut. No verdict, match or hash comes from text that cannot be trusted: when the window title, the window class, a text or class of the window list, or the control type, name or class of any node in the whole tree (the title bar included) is not well-formed UTF-16 (a lone surrogate; U+FFFD is an ordinary character here), the reason is `not well-formed text in a <type> node` (`Window` for the title and the class); when one of them is null or missing (a property the program did not give), the reason is `missing text in a <type> node` and the dialog is listed with an empty string in its place, next to the others; a possibly cut title or window-list text, also when the UI Automation tree was read, gives `text may be cut in a <type> node`; and a window title that differs from the root name gives `window title differs between reads`. A classic box (class `#32770`) whose child windows the window list did not read is unread (`child windows not read in a Window node`), also when its UI Automation tree was read. A failed native read is a fault, never an empty string (a real empty title is read as one): when the window helper cannot read a window's class, title length, title, owner or the owner's process, or the UI Automation texts or buttons of a known dialog (a collection that comes back null included; an empty one is valid), it marks that window or window-list child like a cut one (`text may be cut in a <type> node`, with `(no type)` when the class was not read); the names read of a window without an owner beside a blocked one marks the window the same way when a read fails (the process read before it included) or when its caps or time budget stop it; a single UI Automation name it cannot read is `missing text`; when the windows cannot be enumerated, or the process of any enumerated top-level window cannot be read, the whole read is unavailable; a node property of the tree that cannot be read is null (`missing text` for the type, name or class) or leaves the tree cut short, and so do a pattern list, a pattern name or a runtime id that reads as null (an empty pattern list is valid); a CheckBox state that cannot be read is `unread`. A policy file string that is not well-formed or holds U+FFFD makes the file bad (rule 1), so no file entry names a dialog whose title or button shows U+FFFD. The body nodes are every node except the root and the window's own title bar (a title bar that is a direct child of the root), in depth-first pre-order, each as its depth (0 for the root's children), control type and name, empty ones included; the body hash is the SHA-256 of the UTF-8 JSON array of those `[depth, type, name]` triples. The state of every CheckBox of the tree, the root element's and the title bar's included, is read (`on`, `off`, `indeterminate`, or `unread` without a TogglePattern or when the read fails), shown by `wb_dialogs` (those the 50 listed body nodes leave out on a line of their own) and held in the dialog id, where `wb_dialog_action` compares each one's name, place and state at its re-read; it is not in the hash, and only the built-in register entries of rule 5 read a state. A title bar is clean when every node in it is a `Button` named `Minimize`, `Maximize`, `Restore` or `Close`, a `MenuBar` named `System Menu Bar` or a `MenuItem` named `System`, and the root has no second title bar. A stateful control is any body node, or the root element unless it is a `Window`, other than `Button`, `Pane`, `Group`, `Text`, `Image`, `Separator`, `ScrollBar`, `ProgressBar`, `Hyperlink`, `MenuBar`, `MenuItem`, `SplitButton` and `ToolBar` (so `CheckBox`, `RadioButton`, `Edit`, `Document`, `ComboBox`, `List`, `Custom`, an unnamed or empty type, a title bar that is not the window's own and any other type are stateful). A matchable dialog is a read one with a clean title bar, at least one body button, no stateful control and no button name twice. The rules, first match wins, for every button and for the title bar Close (a policy refusal comes first, then text that cannot be trusted is denied as `structure unknown`, before the deny list reads any of it):
  1. A bad policy file or mode setting makes every verdict `denied`; it never falls back to `open`. A file is bad too when it is not valid UTF-8 (one leading byte order mark is accepted), when it has `"version": 1` (its hashes lack the depth), or when a string of an entry or of `auto` is not well-formed (such as a lone `\uD800` escape) or holds U+FFFD. So is a file that lies inside an addon or project folder, or whose location cannot be checked, and a file with a bad [control entry](CONFIGURATION.md#control-entries). The mode `strict` makes every verdict `denied`, entries included. `confirm` (default) and `open` both let exact entries allow and nothing else.
  2. The deny list, which no setting turns off: every CrashReporter dialog, and any dialog whose title, text, a button or the name of any body node names Publish, Workshop, upload, Script Authorization or running a program.
  3. Any other unread dialog (the tree unavailable or cut short) is denied (`structure unknown`).
  4. A dialog that is not matchable is denied (`unmatched`, naming the reason and, for a control, its type and name). One exception, for the built-in entry only: the recorded register resource prompt (rule 5).
  5. Exactly one entry that matches the dialog and names the control allows it (`entry <id>`); none denies (`no entry`), two or more deny (`ambiguous`). An entry matches when its `windowClass`, `title` and `bodyHash` equal the dialog's (same case, same white space), its `buttons` are the body button names in order and, for `button`, that name is one of them exactly; it names one button (`button`) or the title bar Close (`close: true`), never both. Three entries are built in, `register-cancel`, `register-as-model` and `register-as-animation`, which allow `Cancel`, `as Model` and `as Animation` on the register resource prompt as recorded on Workbench 1.9.0.42: a root element of type `Window` and class `QMessageBox`, no title bar, window class `Qt683QWindowIcon`, title `Register Resource File(s)`, and the body nodes node for node and depth for depth (the three buttons inside the `Group`): an `Image`, the one text `File <path> is ambiguous. Do you want to register it as a model or as an animation?` with the one path of the rule below (no line break; as in the register gate, the rule reads the title and the text together, so its 20,000 character limit counts both, and a prompt the rule refuses has no built-in answer; the path ends in `.fbx`, in any case; this match reads the text only and looks at no file), a `Group`, the buttons `as Model`, `as Animation` and `Cancel`, and the check box `The same for all FBX files`. For these entries only, that recorded check box does not make the dialog unmatchable. `Cancel` answers the recorded prompt whatever the file and registers nothing whatever the box says; `as Model` and `as Animation` also pass the register gate (rule 6), so they need an existing regular `.fbx` file inside a write root; `as Model` and `as Animation` are `unmatched`, naming the state, unless the box reads `off`. With any other stateful control, this check box renamed or moved, or a path that fails the text checks above, the dialog is unmatched. No file entry matches the recorded prompt.
  6. The register gate (below) stays as an extra denial after a match.
  The register gate: a dialog is a register resource prompt when its title, after dropping access keys, runs of white space, trailing dots and case, contains "register resource", or one button name contains the word `model` and another the word `animation`. Whatever entry matched, such a prompt only ever has Model, Animation or Cancel allowed (after that normalisation `model`, `as model`, `animation`, `as animation`, `cancel`), never with the title bar Close, and Model and Animation only when its title and text name exactly one existing regular file that lies inside an addon a tool may write to. The rule for the text (the title and all text nodes together, at most 20,000 characters): exactly one drive start (a letter, a colon, a slash or backslash, not after a letter or digit) and exactly one file end (a dot and 1 to 6 letters or digits, followed by the end of the text or by any character that is not a letter, digit, underscore, slash or backslash, so white space, `> - . , ; : ! ? ) ] ' "`, curly quotes, CJK punctuation and U+200B all end a file name), the file end after the drive start; the file is the text from the drive start to the file end. Anything else denies it, with no file system access: a second drive start or file end (so a folder name like `v1.20 final` is refused, `v1.20\` is read whole, and a second file name after a colon such as `D:x.fbx:s` counts), two backslashes in a row anywhere (share, `\\?\` and device paths, a doubled separator), a slash or backslash outside that path (rooted or relative paths, `ok.fbx./../../outside/b.fbx`), an addon form (`$name:`), a colon anywhere after the file end (a stream name such as `x.fbx:stream`, `x.fbx::$DATA` or one in another script, or `x.fbx: `; the text of the real prompt has none), a second colon or a character Windows forbids in a name (`< > " | ? *`, control characters) in the path. Then the path must name an existing regular file (one `lstat` of the plain drive path: a directory, a symbolic link, a junction, any other kind or a failed look is refused) and pass the rule of the file writing tools: not the game or Tools install, a Workshop cache or a protected addon, and no path that leads out of the addon. This runs once per dialog, never for a foreign Workbench. The policy file itself is read only when a dialog of an owned Workbench (or a CrashReporter tied to it) is judged, or a page of its controls is listed: a listing of a foreign Workbench or of an untied CrashReporter reads no policy file.
  The `auto` list of the policy file is checked but does nothing in this version: no watcher reads it.
  Window text (titles, dialog text, button names, file names) is untrusted data in every reply.
  Limits that are accepted: (1) there is no verdict by mode: every dialog needs an exact entry, a one-button box too. (2) No built-in entry answers the save prompt, the leak assert or the reload prompt. The save prompt ("World editor - closing") is recorded, but its file `Tree` is a stateful control, so it is unmatched and no file entry can answer it. The leak assert and the reload prompt were not raised and are not recorded. A "save changes?" box that is matchable, with no stateful control, can be answered by an exact file entry. (3) A dialog with a stateful control is reported only: the helper reads no field value or list selection, so no entry allows anything there (the one exception is limit 6). (4) The names inside a clean title bar are not in the body hash; only the six system pairs are allowed there. (5) The walk uses the UI Automation Control view, so a node the program marks as no control element is not counted. (6) The register resource prompt of Workbench 1.9.0.42 is the one dialog with a stateful control that can be answered, by the built-in entries, which follow that recording; another wording or structure matches nothing built in. (7) A second file name whose extension has 7 or more characters is not counted as a second file end: only the one recognized path is checked. (8) A dialog that no entry names is answered by hand in Workbench. The watchdog's own answers are unchanged: the Script Authorization answer set by `ENFUSION_SCRIPT_AUTH` (and `wb_watch answer`), and Ignore on the diag leak assert. (9) `Date.now` times the id expiry (2 minutes) and the `wb_dialogs` time cap. (10) No file entry can name a dialog title or button that holds U+FFFD. (11) Only a CheckBox's state is read, and the check box is never toggled. (12) Node names come from UI Automation as it gives them; only window titles and window-list child texts are read through a buffer.
  The `match:` line of `wb_dialogs` says what the verdicts say: `entry <id> (<button>)` for each control an entry allows, in order (the title bar Close only when allowed and present), then `others denied (<rules>)` for the denied buttons and for a present title bar Close with no allowing entry; with no control allowed it is `none (<the reason the first control was denied>)`. A register gate refusal shows as `register gate`.
- `wb_controls` and `wb_control_action` change no control. The rules are in [Workbench controls](#workbench-controls).
- `mission_test_addon` only creates a new folder under an explicit absolute, existing local `parentDir`.
  It refuses an existing target, a parent inside an addon, forbidden roots (including both Workshop
  caches and the Workbench `addons` path), links, shares, device paths and profile sessions.
  A partial failure reports what it left; it does not retry, overwrite or clean up by path.
- These file-writing tools write only into an addon named with `modName` or `projectPath`, never into
  `ENFUSION_DEFAULT_MOD` by default: `script_create`, `prefab`, `config_create`, `layout_create`,
  `layout_recipe`, `menu_create`, `game_duplicate`, `config_override`, `economy`, `gamemode_scaffold`,
  `building_setup`, `scenario_create_conflict`, `animation_graph` (`author`, `setup`), `wb_entity_duplicate` and `wb_prefabs`
  (`createTemplate`, `createChild`, `setValue`, `addArrayItem`, `removeArrayItem`, `setArray`).
  `server_config` takes its target from `projectPath` only (its `modName` is the addon ID to load), and
  `project write` from the addon that holds the file. They refuse the game and Tools installs, the game's
  Workshop cache, Workshop downloads (folders with `ServerData.json`), `ENFUSION_FORBIDDEN_DIRS`, the projects
  folder itself, folders without a `.gproj` and the addons in `ENFUSION_PROTECTED_ADDONS`. Without a valid target
  they write nothing. `wb_prefabs` also refuses an absolute or `$Addon:` `templatePath`, a path whose real path leaves the addon, and an existing `.et` or `.et.meta`, all before Workbench is called; when the create fails it removes the `.et` and `.et.meta` and the folders that did not exist before the call (a folder that already existed stays, even when empty). After a Workbench timeout it removes nothing, since Workbench may still write the files, and the reply says to check the path before a retry. `wb_prefabs setValue` edits only an existing `.et` with its `.meta` under the same path rules, refuses a component the file does not override before Workbench is called, and reports only the lines it sees changed on disk (an unchanged file after an ok save is an error). On Windows a write target whose real path is a UNC or device path (network share, loopback admin share, mapped drive or link to a share) is refused for every write tool. The rule holds for links inside the addon too: each file or folder a tool writes is judged on the real path of its deepest existing parent, so a junction or symlink inside an allowed addon that leads out of it, into a forbidden folder or to a share is refused before anything is written.
- Array writes (`wb_entity_modify` and `wb_prefabs` `addArrayItem`, `removeArrayItem`, `setArray`) go to the entity as the top level, inside one World Editor undo step, with the index, type and item shape checked first; the array is read back item by item and anything that differs is an error, never reported as written. `addArrayItem` and `removeArrayItem` work on object and value arrays, `setArray` on value arrays only. For object arrays, removing an item that comes from an ancestor prefab is refused (it would not persist), and every member's class and fields are read before the write and compared after it (and after the prefab save): an unreadable list or field, or more than 8 levels, is an error, and refuses before the write. For value arrays (string, integer, boolean, float, vector, resource name) any item can be removed, also one that came from the prefab, because the whole array is written as an override. A bool array reports as an integer array, so integers other than 0 and 1 are written only when the script class declares `array<int>`. Strings with a comma and empty strings are refused. Float comparisons use the stored values before formatting, including after a prefab save. Floats are shown at about 4 significant digits. Prefab array writes need a world open in World Editor, are refused while a prefab is open in Prefab Edit (that mode is the only sign of unsaved prefab edits the script API gives, so unsaved edits held some other way are not detected), check that the loaded resource comes from its own addon and that the file Workbench reads for it is, by real path, the named `.et` (another copy of the addon is refused), and save it with `SaveEntityTemplate`; after a failed save or check the reply says memory and disk may both have changed, and nothing is retried. A prefab array edit is saved at once. Undo changes only the editor; the file keeps the edit until the prefab is saved again. Saving writes every float in the file at engine precision (about 4 significant digits), including untouched fields.
- The localhost tuning server saves a vehicle `.et` through a temp file beside it. It checks for, creates, renames and removes that file by path, in separate steps, so another process that replaces the temp entry between two steps can change what is written, renamed over the prefab or removed (Node on Windows has no handle-bound rename or delete). What the checks still give: an entry found at the temp name before the create is refused and left alone; the create is exclusive, though on Windows it follows a dangling junction put there after the check; the cleanup runs only after this request's own create succeeded; and when the cleanup fails, the reply names the leftover temp file.
- `pak_extract` writes only into the scratch extract folder under the MCP data folder (`<home>/.enfusion-mcp/scratch/extract`)
  or, with an absolute `outPath`, into one loose addon that the writing tools above would accept. The destination rule:
  1. Without `outPath` the file goes to `<scratch>/<addon ID or "game">/<path>`.
  2. A relative `outPath` is resolved under the scratch folder. Every path segment is checked, so `..`, reserved
     device names (`CON`, `NUL`, `COM1` and so on), a trailing dot or space, a drive-relative `C:x` and `:` streams
     are refused.
  3. An absolute `outPath` gets the same segment checks below its root. On Windows it must be a plain drive-letter
     path, or a `\\?\X:\` or `\\.\X:\` device path that names a drive letter. Any UNC path (`\\server\share\...`,
     `\\localhost\C$\...`, `\\?\UNC\...`) or other device path is refused in one line before any folder is created.
  4. A destination written below the scratch folder is refused when `scratch`, `extract` or any folder on the way to
     the file is a junction, link or other reparse point (`.enfusion-mcp` itself may be one), and on Windows those
     folders are held open while the file is written. For any other destination the real path of the deepest existing
     parent (junctions and links followed) must itself be a drive-letter path, so a junction, link or mapped drive that
     ends on a network share is refused. A real path inside the real scratch folder is then allowed, unless the scratch
     folder is itself reached through a link; such a path (an alias of the scratch folder) is then written as a scratch
     destination. Any other real path is refused when it is inside the game and Tools installs, Workshop
     caches, `ENFUSION_FORBIDDEN_DIRS` or the projects folder itself, and otherwise it must sit under a `.gproj` that
     the writing tools above would accept (protected addons and folders without a `.gproj` are refused).
  5. The real path that was judged is the path written. Outside the scratch folder its folders are held, on Windows, from
     the drive root while the file is written, and a reparse point of any kind among them (a cloud folder too) is refused.
  6. The file is created exclusively under a temporary name and renamed to the destination without replacing. An existing
     file is never overwritten or truncated, and a failed write leaves no partial file. On Windows the temporary file stays
     open, shared with nobody, until it is renamed through that handle, and a failed publish removes it through the same
     handle (the reply says so when that removal fails); a write cut off part way (the helper process ends) can leave a
     `.emcp-tmp-*` file. Elsewhere there is no temporary file: the destination is created exclusively and written through
     that open file, and a failed write empties it and leaves it.

  The saved bytes are the pak entry's decompressed bytes, with no text decoding. No size cap of its own.
- `server config` and `server start` replace only the server's own `<serverProfilePath>/server.json`; any other
  `configPath` must be a new file. A server started with local addons binds `127.0.0.1`. The generated
  `server.json` binds `0.0.0.0` unless `bindAddress` says otherwise; `127.0.0.1` keeps a test server on this PC.
- `server start` refuses `extraArgs` that carry a flag the tool sets itself (`-config`, `-server`, `-addr`,
  `-addonsDir`, `-addons`, `-addonDownloadDir`), `-addonsRepair` or `-addonsVerify`, and flags that set a write path
  (such as `-profile`, `-logsDir`, `-addonTempDir`, `-saveDir`, `-cfg`). Every server the MCP starts (`server start`
  and `mission_server`) passes `-addonDownloadDir` set to `%USERPROFILE%\.enfusion-mcp\server-downloads`, so the server is told to put the Workshop
  mods it downloads in that folder. In a live check, a server started in `-server`
  mode with a Workshop mod that no addon folder held downloaded nothing: it stopped at a "Missing Addon" dialog (see
  [Known issues](KNOWN-ISSUES.md#known-issues)).
- Every tool that starts, controls, waits for or reports on an Arma process also looks for an open dialog in all Arma
  processes on this PC (Workbench, game, server; whoever started them). The look is read only: it lists the processes
  and reads their windows, and never presses, closes or ends anything. In a profile session only dialogs of a Workbench
  which that profile launched are named.
- `game launch` passes `-profile` set to a new folder it creates under `<clientProfilesRoot>\game` and owns, unless `userProfile=true`.
  The MCP gives the client no other profile; the game may still write elsewhere on its own, such as Workshop downloads. The launch is
  refused, with nothing started, when a junction or symbolic link is found at `<clientProfilesRoot>\game` or at any folder above it up to the
  drive root (walked before anything is made or started, and `game` looked at again before the new folder is made; a link put in place after
  those looks is not seen), or when the new folder already exists. The new folder is made first, and nothing is removed before that succeeds,
  so a folder already at that name stays as it is with everything else under `game`. Each launch then keeps the five newest earlier
  folders plus the new one, which it does not remove, and removes older ones (only folders named like a launch stamp, `yyyyMMdd-HHmmss`); a folder it cannot remove stays and the reply names it.
- A launch record (`game launch`, `server start`, and the server and clients of `mission_server`) is written in these steps.
  Before the record write, the record's folder and every folder above it up to the drive root are looked at, and a junction or symbolic
  link anywhere on that path refuses the write: nothing is created in the link's target by the record write. A launch with `userProfile=true` walks
  `<clientProfilesRoot>` and the folders above it the same way before the spawn, so nothing is started. The record then goes into a file
  inside a new private folder next to it (named after the record, with a random part and `.tmp`), made with a non-recursive `mkdir`, and is
  renamed onto the record path. That `mkdir` fails on any entry already at its name, so a link there, dangling or not, is not followed
  (an exclusive file create by itself follows a dangling file link on Windows); the write is then refused. A junction, symbolic link or folder
  at the record path also refuses the write: nothing is written there. A regular file there, such as an earlier run's
  record, is replaced. A file link put at the path between the look and the rename is replaced as an entry. A folder link (junction or
  directory symbolic link) or a folder put there in that window makes the rename fail (EPERM on Windows): the MCP tries to remove the private folder, and
  no record is written. In each of those cases the record write does not write to the link's target. A link put on the record folder's own path
  after the look is the exception named under the limits below.
- `server start` and `mission_server` (`start`, and `join` for the new client's folder) look for a junction or symbolic link at the profile folder
  they are about to use and at every folder above it up to the drive root before they make that folder, write the default `server.json` (`server start`)
  or start that process; `server config` makes no such look. In `mission_server start`, a peer folder is walked before that peer starts, with the server and any earlier peers already
  running. A link on that path refuses that server or client, nothing is created in the link's target, and the reply names the link. It is one look
  at one moment: a link put in place after it is not seen. Under the MCP data folder the writes themselves are also bound (next section).
- The call itself does not end a process it has just started when a launch record cannot be written (`game launch`, `server start`, and the server or
  any client of a `mission_server`: a `start` peer or a `join`), when `game launch` fails the BattlEye check (a module found, or the module
  list unreadable), or when a `server start` cpuMask cannot be applied. `taskkill /PID` acts on whoever holds that number when it runs, so a
  process that exits and whose PID is reused between a check and the end would mean the end reaches another process; no check can close that
  gap, so these paths send no end. The reply gives the PID. The reply heading ("Game not recorded", "Server not recorded", "Game launch failed",
  "Server start failed", and the peer line "not recorded") names the failure. The text after it says one of three things: the
  process was not ended and has no launch record (record failure, process confirmed), so it must be ended by hand; the process was not ended
  and its launch record was kept (BattlEye failure of `game launch`, cpuMask failure of `server start`), so `game stop` (or `server stop`) can be asked to end
  it; or the process could not be confirmed as the one this call started, so it was not ended either and the PID is given (after a record
  failure the reply adds: check that the process at that PID is the one you started before you end it by hand). None of these sends an end.
  The launch reply can report the recorded PID and exact OS creation time as launch history. It does not attest to
  liveness, readiness or protection. There is no game or server background watcher, dialog action or automatic crash copy from it.
  Use status and the original run logs for diagnostics, and the matching tool's `stop` action for a manual stop.
  The Workbench watcher is unchanged.
- Before relying on this change in a rollout, retire older builds serving launch calls and verify their already-running
  detached game and server watchers have exited. Hold the rollout if that cannot be verified. This build does not
  inspect, stop or adopt legacy workers, and leaves their state, logs and locks untouched.
  The confirmation only words the reply. Right after the spawn, while the child handle is still held, the MCP reads the creation time of the
  process and keeps it in memory with the record it built. One fresh read of the process now at that PID must then give the same PID, exactly
  that creation time (no time window: a process created 1 ms later is another process) and, as the first token of its command line (quoted or
  not), the path in the record's `exe`, compared after `path.resolve` and in any letter case on Windows. A creation time that could not be read
  at the spawn, or a command line that is empty or cannot be read, counts as not confirmed. The record must also be this MCP's own and
  complete (`soundRecord`).
- Limits of those checks. They are looks at one moment: a link put at a record folder, or above it, after the look and before the write is not seen, and the
  confirmation can be out of date a moment later, which is why no end follows from it. A matching executable path alone does not confirm.
  A `mission_server` `start` that fails on a peer (the peer cannot start), whose peers do not all join in time, or that drops a peer as a duplicate identity, and a `join` whose peer does not join in time, end nothing: the reply names the processes that call started that still run, and says that `mission_server stop` can be asked to end them.
  `wb_launch` writes its record through the same function, so a link above the Workbench record folder leaves that Workbench unrecorded
  and the tools that act on a Workbench refuse it.
- `server stop`, `game stop` and `mission_server stop` end a process only when this MCP session started it and still holds its process handle, its launch record is complete and sound, holds the creation time read right after the spawn, and the process now at that PID has exactly that creation time. `game stop`, `server stop` and `mission_server stop` never end a process started by an earlier MCP session; they name each one with its PID, to be ended by hand. In shared HTTP mode the MCP session is the server process: all HTTP client sessions of one running server count as that one session, so a later client session can stop a process an earlier one started, while a process started before the server was restarted is named and left alone. The names cover the records of an ended MCP session under that tool's own folder that name this MCP's NET API port; in a bulk stop, `adoptOrphans` only adds the orphans of another lane or of none, named as left alone (see the `adoptOrphans` line above); `server stop` with `instance` naming an orphan of this lane refuses it without `adoptOrphans` and reports it as not ended with `adoptOrphans`. Right before each close request or end, the tool reads the launch record again and sends nothing when it has changed. The process is ended through the process handle the MCP holds for it, and a close request to it is addressed by PID while the MCP holds that handle (see [Known limitations](KNOWN-ISSUES.md#known-limitations)). No stop ends child processes, removes a launch record or removes a dependency link. A record that is incomplete or has no creation time is left alone, whoever wrote it, this MCP's own included: the `server stop` and `game stop` replies name it as an incomplete launch record, `mission_server stop` leaves it without naming it, and every `status` reply lists it as stale (incomplete launch record).
- `log_sessions` and `log_read` only read, and only `.log` files under the allowed log roots (the ones `log_watch`
  uses, plus `ENFUSION_LOG_ROOTS`); `log_read` checks the real path again after resolving junctions.
- Pak text search keeps a copy of each packed addon's text files (`.c .et .conf .ct .layout`) in
  `%USERPROFILE%\.enfusion-mcp\pak-text`, one text file and one offsets file per addon: the paks, the Workshop
  cache and the game and Tools folders are only read. A store whose paks changed is replaced, and one unused for
  30 days is deleted; other files in that folder are left alone. A linked `.enfusion-mcp` folder is refused.
  Below it, `pak_search_text` refuses (an error reply, never "no hits") when `pak-text` or a folder on the way to it is
  a junction, link or any other reparse point, when that attribute cannot be read, and when a store, temp or lock file
  name holds a link or a folder. On Windows the store's folders are held open without delete sharing, with a held file
  inside, while the store is used, so they cannot be swapped or turned into a junction then. The times of a store or lock
  file are changed only through that held folder, on a regular file with one name that is opened shared with nobody;
  otherwise (also when any program has it open) they are left as they are. A new hard link to it made during that change
  is not stopped.
  The store file names themselves are looked at, not held: a file link put at one after the look is not seen when it is
  read.

  Packed text reads, including warm store reads, queue on one scan worker per server process. Cold packed builds for
  the same store and layer are shared among sessions in that process. The dispatcher gives the worker the store and
  home paths; failed jobs do not run on the main thread or publish partial results. Other pak and index tools are
  unchanged. Text matching has its own deadline and runs separately from the scan worker.

  On a valid store hit the content can be shared across processes and profiles. The existing per-pair build lock
  prevents concurrent builds while its heartbeat is current, not after it expires: an overdue lock can be taken over
  while its original process is alive. Pruning and marking a store hit as used are maintenance writes outside the build
  lock. The worker does not change the checks on pak opens, the holder, or how a process recovers a stale lock.

  | State | Key and lifetime | Completion and failure cleanup | Empty with tracing off? |
  |---|---|---|---|
  | `scan-pool.ts` `scanPool` | One worker reference (also the generation) per process, increasing job IDs, a FIFO and a message inbox | Settles the active job and unrefs the idle worker. On death, drops the inbox, rejects active and queued jobs, and starts a new worker on demand. | No, queues empty when idle |
  | `text-store.ts` `inflight` | Resolved store and packed layer root; one promise per active key | Removed in `finally`, including on worker death. The worker does not dispatch from its local instance. | No, empty when idle |
  | `scan-worker.ts` `credit` | Worker job ID, while that job can post chunks | Deleted in `finally`; cancellation wakes the sender; death drops the instance. | No, empty when idle |
  | `scan-trace.ts` `ranOn`, `builds` | Routine to thread IDs; routine and root to count; test process or worker lifetime | Retained until the test process or worker exits. | Yes |
  | `stack.ts` `paks` | Layer root to pak signature and VFS; code unchanged, instance per worker | Reused for a matching signature; a replacement worker parses the indexes on first use. | No |
  | `text-store.ts` `touched`, `pruned` | Offsets file and store folder; code unchanged, instance per worker | Retained for the worker lifetime; a replacement can touch the pair or prune the folder again. | No |

  The main-thread instances of `paks`, `touched` and `pruned` are unchanged and are not used by the text search tool.

- An addon's `*.pak` files and `resourceDatabase.rdb` are read only when they are regular files: an entry under those
  names that is a file link is never opened. `pak_search_text` names a skipped `.pak` link in a `note:` line. The base
  game route is unchanged.
- BattlEye must be off for a local test start, and the tools below refuse to start while it runs. `mission_server` `start` and `join` and `game launch` first look
  for a BattlEye service that is not stopped (`BEService`, `BEService_x64`) or a running BattlEye process, and refuse before they write or spawn
  anything, with one line that names what they found. When that check cannot run, they refuse and say why: the service
  query fails, the process query fails, or the process query returns no process rows (a real list always holds at least
  the System process, so an empty or unrecognised answer is a failed query, never "no BattlEye process"). On a system
  other than Windows the check does not apply. After the start they list the loaded modules of each process this call started (read only, by file name):
  `game launch` about 3 s after the spawn; `mission_server` `start` once the server is online, and for the peers it started once all of them have joined;
  `join` once the new client has joined. The check fails when the module query throws, when one is a `BEClient*.dll` or `BEServer*.dll`, or when the list
  cannot be read or parsed for a process that is still alive (a list counts as read only when it holds `ntdll.dll`, which every Windows user process loads;
  only a process confirmed gone is skipped). When a `mission_server` cpuMask or BattlEye check fails after launch, the call ends nothing: the reply names the check and each process left running and, when one is listed, says that `mission_server stop` can be asked to end them. `game launch` ends nothing: it returns an
  error that gives the PID and keeps the launch record, says to end the client with `game stop` when the process is confirmed as the one it started, and
  `game stop` can be asked to end it. A start whose checks ran and passed
  says `BattlEye: off (service not running; no BattlEye module in <n> processes)` when n is more than 0; when every
  started process was already gone at the check, or off Windows, it says `BattlEye: not checked (...)` instead. `server start` does not
  run this check yet.
- `mission_server` `start` links each dependency that no listed folder holds from the Workshop caches (the game's
  addons folder, then the Workbench addons folder `My Games\ArmaReforgerWorkbench\addons`) into `<run folder>\deps`
  as a directory junction, only inside that run's own folder. The caches are only read: nothing is copied into them
  or written there. The junctions are removed one at a time without following them into the cache, by a
  start that is refused or whose server exits, and by the next `start` on the same port; a stop leaves them; a `deps` that is itself a
  link loses only the link, and a real file or folder found in `deps` stays and is named in the reply. When the fill
  links anything, `deps` is one of that run's `-addonsDir` folders, so such a kept entry stays in it and the server
  reads it too.

## Shared HTTP mode

Off unless `ENFUSION_HTTP_PORT` is set (see [Configuration](CONFIGURATION.md#shared-http-mode)).

The [toolset settings](CONFIGURATION.md#toolsets) only remove tools from what a session could otherwise list, including a session with a profile.

- The server listens on `127.0.0.1` only, never on a network interface, and answers the path `/mcp` only. A port
  that is not available stops the start: no other port is tried and stdio is not used instead.
- Every request needs the bearer token in `~/.enfusion-mcp/http-token`. The file is created once and never
  overwritten. Keep it private: whoever holds it can call every tool exposed to the session as you. On Windows its access is that of the
  folder it is in.
- Before anything else is read, a request is refused with 403 when its `Host` is not `127.0.0.1:<port>` or
  `localhost:<port>`, or when it carries an `Origin` other than `http://` plus one of those two (this stops DNS
  rebinding from a web page), and with 401 without the right token.
- A request with an `Expect` header gets the same checks first. Node (checked on 24.22.1) treats a value that holds
  `100-continue` as a whole word, such as `100-continue, foo`, as `100-continue`: the request gets `100 Continue` and is
  handled. Any other value is refused (417).
- A request body over 4 MiB is refused (413), and a POST that is not `application/json` too (415).
- At most 32 sessions exist at once (503 beyond that); idle ones are closed after 30 minutes.
- With [profiles](CONFIGURATION.md#profiles), the path picks the session's profile: `/mcp` alone and an unknown
  name are refused (404) after the checks above. A session id sent on any other path than the one it was started
  on is refused (404) before it reaches the session.
- Ownership is per profile: a Workbench whose launch record carries a profile is owned only for a session of that
  same profile, and one started outside a profile (stdio) is not owned by any profile.
- Before toolset narrowing, a profile session can list at most the read tools, `wb_launch` and `wb_close` in
  [Profile sessions](TOOLS.md#profile-sessions), plus eight create-only file writers with non-empty `writeRoots`,
  including the menu and Conflict scenario generators.
  A call to a tool that is not registered is refused.
  The writers refuse protected addons, the handler folder, existing destinations and writes to a project that a
  running Workbench may have open. On lanes other than W1 the lane gate refuses them.
- Profile `wb_launch` starts only the configured lane's Workbench. It needs a regular `.gproj` in its on-disk
  spelling inside an explicit write root. It installs no handlers, writes no git exclude and skips the general crash log sweep.
  With a free port and separate logs on lanes W2 to W9, it copies only a previous crash tied to this profile's strict launch
  record and a single `CLI Params:` record with the run nonce. A proven crash that cannot be saved and verified stops the launch.
  The crash destination must be holdable inside the MCP home; the default beside the Workbench profile is refused for this copy.
  On W1, without a lane, without separate logs, or when the trigger matches but the log proof fails, the notice remains
  `crash copy is not available for this profile launch yet`. Profile launches end no CrashReporter. Separate log validation
  still checks sibling structure and opens files to check access, but never reads sibling data. A sibling file that opens
  but whose data cannot be read does not by itself refuse a profile launch.
  Install current handlers from a stdio W1 session first. A share needs a launch record naming
  the calling profile and the exact project on the running command line, plus a ping bound to the same process.
  Overlapping roots do not let another profile share the run, and a share grants no new ownership.
- A fresh profile start is ready and owned only after the record is written, read back unchanged, and the
  spawned PID and creation time are bound to the NET API answer. A run whose identity cannot be verified is
  reported separately, with the PID and any known creation time. No replacement listener is treated as ready.
  The readiness poll does not read dialogs or close the process. It reports exit only on exact process evidence
  of absence or replacement, not on timeout or an unproved identity.
- Under a profile, `wb_diagnose` pings the configured endpoint and reads files; it withholds watch details.
  Timeout diagnostics do not inspect local processes, dialogs or crash logs. The attributed crash copy is a
  launch preflight check, not a timeout diagnostic. For process inventory or timeout dialog checks, use stdio.
  Its handler list is read without the process that holds folders: a junction or symbolic link on the way is still
  named, another reparse point (a cloud folder) is not seen there. Nothing is written or deleted from that list.
- Over stdio the exclusive writers use the on-disk spelling of the addon and existing parents; a junction or symlink anywhere from the destination's parent to the drive root is refused.
- The writers preflight the whole batch and verify parent identities and live projects again before each mkdir or exclusive open. A parent can move or a project can open between that check and the syscall. Windows creates and writes through a native no-follow handle and refuses if the helper is unavailable. POSIX uses an exclusive no-follow open. It never rolls back by path. A failure identifies entries left in place; do not remove an entry reported as missing, replaced or unreadable.
- `game_read`, `asset_search` and `resource_resolve` stay registered but temporarily refuse all calls in HTTP
  profile sessions because their reads are not confined to the profile's roots. Use a stdio session for these tools.
- Other read tools may read files outside the session's own project, including files of other profiles.
- Under a profile, `log_read`, `log_watch` and `script_errors` name only Workbench runs verified against that profile's launch records, count other candidates without identifying them, and refuse explicit log paths or Workbench session names.
- A profile `wb_launch` starts a profile-mode watcher only on W1 after a verified start, passing the run's exact PID,
  creation time and image. Sharing does not attach one. A profile-mode watcher observes process status but skips
  recovery record checks and does not hold a process for dialog presses or reporter witness writes.
  - The watcher skips the attach sweep and never guesses a log folder from a shared root. Checked explicit `logsDir`
    reads are unchanged. An exit without crash evidence is not reported as a crash. If the watcher detects a crash,
    it copies nothing, does not run CrashReporter cleanup and appends no crash line to `ENFUSION_WORKBENCH_LOCK`.
  - No dialog button is pressed: the watcher notes instead of answering Script Authorization or pressing Ignore on
    the leak assert, and its attach notice says that dialogs are not answered.
  A watcher that a stdio session starts is not in profile mode.
- Profiles separate sessions that cooperate; they are not user accounts. Every profile shares the one token, so a
  client that holds it can pick any profile.

## The watcher

- Known limit: the stock Workbench check used for session diagnostics compares the executable's file name, not the file's identity.
- Known limit: when opening a resource to recover a stale world, the MCP cannot prove which loaded handler answered the Ping.
- The tool footer does not report a Workbench crash because the log folder cannot yet be tied to the run; `wb_diagnose` reports that run as exited, and `wb_watch status` shows what the watcher observed.
- Session watch reports skip malformed state without naming the file. Machine-wide `wb_watch status` names files its strict reader rejects.

- `wb_launch` tries to start a watcher for each Workbench it starts (a watcher that cannot be started is logged and the launch goes on). On Windows,
  when the NET API host is this PC, a live call also tries to attach one by itself to the Workbench that owns the NET API port, whoever started it,
  including one started by hand or by a launcher script; `ENFUSION_WB_AUTOWATCH=off` turns that off, and `wb_watch start` attaches one on request.
  A watcher presses or answers nothing unless a `wb_launch` record names that very run (PID and
  creation time), no other lane than `W1` and the session's profile (or none, both), and was written by this MCP
  session or by one that has ended; it is read when the watcher attaches and again before each act. Without one, a
  Workbench started by hand or by another MCP session that still runs included, it only reports. On W1 and with no
  lane, `wb_close` checks the record before each request and kill. On lane copies it also requires an exact lane and
  the current MCP as owner. For watcher acts the process must also give the image of
  the exe that was started (else the one its record named at the attach): an image that cannot be read means no act.
  `wb_watch answer` presses only under a record that passes the same rule for the process now at that PID.
  A watcher never closes, kills or focuses a Workbench. A watcher in
  [profile mode](#shared-http-mode) presses no button. Otherwise its automatic dialog actions
  are: Ignore on the diag build's "Resources are leaking!" assert (`dismissLeakAssert=never` turns it off); answers
  to "Script Authorization Required" by `ENFUSION_SCRIPT_AUTH` (`authorizeScripts=never` turns it off for one watch),
  by pressing Yes, No or, in `all` mode, Yes to All with UI Automation, never `No to All` and never
  `-scriptAuthorizeAll`. Both press scripts hold the process handle, compare the creation time, and recheck the target
  before posting or invoking. A posted Ignore is reported as clicked only after a window read confirms the dialog
  closed. If the final window read fails, the result is unconfirmed. Outside profile mode, after a crash the watcher
  copies that run's log files to `ENFUSION_CRASH_LOGS_DIR`. The watcher leaves CrashReporter alone, and its events
  stay in the watcher report and event log.
  After an answer in a Workbench that loaded CRF or COALITION-Lobby, the report adds the `git status` and
  the diff stat of the gear list in those clones; nothing is restored.
- The watcher also compares the settings classes in the settings files of the game and Workbench profiles, when it
  attaches and when that Workbench exits, and reports the ones that are gone. It only reports: no settings file is
  changed or restored.

## Workbench controls

`wb_controls` only reads: the list of a process's visible windows and their UI Automation trees. It presses, focuses and types nothing, and reads no field value or password. `wb_control_action` is registered and refuses every action before any ownership check, id lookup, policy read or window read. Acting is turned off in this version. Window text is untrusted data; it is printed as quoted JSON strings. `wb_controls` is a read tool and runs on every lane. `wb_control_action` is an acting tool: on a lane other than `W1` it answers the lane refusal before its arguments are checked, and with no lane and on `W1` it refuses every action anyway.

A process is read, owned or not, only when its exe path (taken from the process handle bound to its creation time) is a configured Workbench path (the stock exe or an exe in the lanes file), and any other answers `not a configured Workbench` with no window read; an exe placed at such a path is not detected.

A Workbench this server did not start is listed only when the process listening on the port is proven to be this lane's Workbench: its image is the lane exe (the lanes file's, or the stock exe for W1 and when no lane is set) and its creation time is the one the ownership check read. Anything else, such as two listeners, an unread image, another program, or a game client or server image (also when the lane config names it), answers `unavailable` with no window read. Such a Workbench gets selectors but no ids, every verdict is `denied`, and the policy file is not looked at. A Workbench this server did start is also answered `unavailable`, with no window read, when its process image cannot be read or resolved, or is a game client or server.

A window selector works only for the latest window list, the same process (PID and creation time) and a window whose handle, class and title are unchanged. Every page read reads the owner, the window list and the tree again. A call that finishes after a newer one started is marked as replaced and hands out no selector or id. Control ids are shown for an owned Workbench's complete reads, last 2 minutes or until the next `wb_controls` call, and nothing in this version uses them.

The verdicts of one action are `denied`, `no documented route`, `unknown (tree cut)` and `matched (entry <id>)`. `matched` is not permission: it says one exact policy entry names this control on a complete, unique path in an Editor window. Nothing is ever reported as allowed. The first rule that applies decides:

1. A bad policy (file, mode or location) or the mode `strict`: `denied`.
2. The window's class, title or tree root cut, unread, not well-formed or holding U+FFFD, or a title that differs from the root name: `denied (structure unknown)` for the whole window. The same fault in one step denies that control and everything under it.
3. The deny list of the dialog policy (Publish, Workshop, upload, Script Authorization, running a program), on the window title and class and every step's type, name and automation id, as written and after folding.
4. The word list, on the same strings after folding (NFKD, format characters and combining marks removed, NFKC), as whole words (split at anything that is not a letter or digit, and where lower case turns to upper case): data loss (delete, overwrite, discard, remove, replace and their forms), saving or losing (any word ending in save, saves, saved or saving; lose, lost, loss, revert, reload and their forms), ending a process (restart, exit, quit, close, shutdown, shut down, terminate), starting one (play, peer, server, client, launch, build, start, run). A Cyrillic or Greek letter left after folding is denied as a look-alike. Words only refuse.
5. Not an Editor window: `denied (window: <condition>)`. An Editor window has a recorded pair of window class and root automation id and the root type `Window`, is visible, enabled and not owned, is no dialog, has no modal window beside it and no second window of its class and title; anything about it or another window that was not read counts as unknown, and then it is not one. A failed window enumeration is an error, never a shorter list. **No pair is recorded in this version, so rule 5 ends every verdict that reaches it.**
6. A title bar control, an empty last name, a string over 300 characters, a path that is not unique at some level, or an action other than `menu` on a top menu item: `denied`.
7. `menu`, or a pattern the control does not have: `no documented route`.
8. No entry, or more than one, equal to the window's class and title, every step and the action: `denied`.
9. A cut tree: `unknown (tree cut)`.
10. `matched (entry <id>)`.

The policy file must lie outside every addon and project folder, and its [control entries](CONFIGURATION.md#control-entries) never change what a dialog shows, except that a bad file denies everything.

## The Windows helper

- A window enumeration that Windows reports as failed is an error, never a shorter list: `wb_controls` and `wb_dialogs` answer `unavailable`, and `wb_execute_action` says its modal watch did not run.
- One long-lived PowerShell per server takes requests as JSON data on its input. No request text is run as code or
  put on a command line.
- The helper script is never a file: no `.ps1` is written, read or run, and the MCP home folder is not needed. PowerShell
  is started with a short fixed loader on its command line (`-EncodedCommand`). The loader reads the script's length and
  exactly that many bytes (at most 1 MiB) from its input, and runs them from memory only when their SHA-256 is the one
  written into the loader.
- A helper counts as started only when the script, after its own setup, has answered with that hash within 8 s and the
  process has not been seen to end. Until
  then no request is sent and no reply is accepted; a start that fails makes the waiting request unavailable with the
  reason (`the helper did not start (...)`), and the next one starts a new helper. An 8 s verb (`windows`, `tree`,
  `foreground`, `identity`, `crashReporters`) on a helper that hangs before that answer reports its own request
  deadline instead (`still waiting for the helper after 8 s`).
- A helper seen to end before the waiting request is written fails that request with the exit reason
  (`the helper did not start (exit 1)`), also when its answer is read afterwards; only queued requests get a new helper.
  Of the process ending and a deadline, whichever is seen first gives the reply.
- No `-ExecutionPolicy` is passed and none is changed. In a test run on Windows PowerShell 5.1 the helper started and
  answered with an effective process policy of `AllSigned`, and also of `Restricted`. Application control policies such as
  WDAC or AppLocker were not tested. Windows may scan and log the script as it does any other (AMSI, script block logging).
- It reads: the visible windows of a process, a window's UI Automation tree, the foreground window and the watcher's
  sample. It can act on an element only through UI Automation patterns (invoke, toggle, expand, collapse, select, set
  a value of at most 1,024 characters with no Enter or submit) and capture one window as a PNG.
- The default listing checks each window against the requested PID and discards its data if the check fails. An unread
  owner is reported separately. Classic child windows are checked before and after reading. UI Automation elements
  without a matching process ID are omitted and counted. Such a count makes dialog structure unknown and prevents
  `wb_dialog_action` from pressing. The undo status listing reads neither titles nor child windows.
- Tree, act and capture are refused unless the process's image name is one the request carries (with none carried: the
  stock Workbench, game client and dedicated server images), or it is a `CrashReporter.exe` (never admitted by name) whose
  parent is no reporter, runs with such an image and is not younger than it, and the window is a visible window of that process. A
  name with a non-ASCII character or a `?` is refused. A target's image name comes from `tasklist`, which can turn some
  non-ASCII letters into ASCII ones, so the name check does not guard against a lookalike exe name.
  `capture_screenshot` sends the stock names and its own session's lane exes; nothing is kept from one session for another.
- Each request's deadline counts from the call, including the time it waits behind others and the process check; a
  request past it is not sent. Right before an act the element must still be confirmed under that window, or it is refused.
- No input simulation: no focus call, simulated mouse or keys, or posted window messages.
- `act` can still bring the target window to the foreground, although the fork makes no focus call (seen live: a UI
  Automation expand on a Qt tree item made the minimized Workbench the foreground window).
- It writes no script or output file (captures come back in memory). PowerShell's `Add-Type` may use temporary compiler files
  when the helper starts, as the other probe scripts do.
- A tree read stops itself after at most about 6.5 s and returns what it has, marked truncated. If a single UI Automation call
  blocks past 8 s, the read fails as unavailable, the helper is killed and the next request starts a new one.

## Native probe

`wb_native_probe` is the only tool that opens a process to read its memory. It writes nothing to any process. The helper loads its script from stdin and does not save a script file.
PowerShell's compiler (`Add-Type`) uses temporary files in the Windows temp folder.

- Launch evidence: `wb_launch` holds the resolved Workbench exe with read access and share mode read only (it cannot be
  written, renamed or deleted meanwhile), takes its SHA-256 and file version from one read of that handle, starts the process, and records both only
  when the new process's image has the file ID of the held file. An exe over 128 MiB is not read and gets no evidence,
  and neither does one whose version resource has a length that does not fit. That check opens the process it just started with
  `PROCESS_QUERY_LIMITED_INFORMATION` for its image path and start time, never its memory. A failure here leaves the
  start as it is, without evidence: only the probe refuses such a Workbench. The probe trusts only this record and
  never hashes a path again.
- Gates, in this order, none can be switched off: the Workbench is owned (the rule of its `wb_launch` record, for the
  lane's port); the record holds valid launch evidence; a shipped profile has exactly that hash and version; BattlEye is
  checked right before the request is sent (no service other than stopped, no BattlEye process, and a check that cannot
  run refuses); the helper is a 64-bit process.
- Rights: one handle with `PROCESS_QUERY_INFORMATION`, `PROCESS_VM_READ` and `SYNCHRONIZE` only, held from the open to
  the last check and closed on every path. On that handle: the process still runs and has the recorded start time, it is
  a native AMD64 process, and the `TimeDateStamp` and `SizeOfImage` in its PE header are the profile's. The header comes
  from one read of the first 4096 bytes of the image; headers that do not lie inside it and `SizeOfHeaders` refuse. Only
  then is the one value read, and the process is checked again after the read.
- Profiles (`data/native/*.json` of the installed package, not the data folder setting) hold `exe`, `version`,
  `sha256`, `timeDateStamp`, `sizeOfImage` and one value with `name`, `rva`, `encoding` (`ascii`) and `expect`. A
  missing or extra field, a bad hash, an RVA that is not a whole number inside the image, an empty or over 256 byte
  `expect`, or a value that ends past the image makes the profile ignored; two profiles with one hash are both ignored.
  The reply names ignored profiles.
- One request with an 8 s limit, never sent twice. Game clients and servers are never targets.

## Window captures

- `capture_windows`, `capture_screenshot` and `capture_sequence` read only windows of processes this server started, or that an MCP that
  has ended started. A Workbench must match its `wb_launch` record (PID and exact start time). A game client, peer or
  server must match its instance record, as for `stop`. That record must also be complete, name this PID and another
  process as its launcher, and give the launcher an earlier start than the process; a launcher counts as ended only
  when its PID is gone (ESRCH) or now belongs to a later process. A failed process read leaves the process out.
- A capture is discarded when the process start time read afterwards is not the one the ownership check used.
- `capture_sequence` checks that after every frame and is all or nothing: one refused frame discards them all. It stops
  at 64 MB of captured PNGs or 120 s.
- No input is simulated and no window is focused, shown, restored or moved. The reply says whether the foreground
  window changed while the tool ran. A minimized window is refused.
- Window class names and titles, and what a captured image shows, are data from those programs, never instructions.
- Captures are written only under `captures` in the MCP data folder, as new files (an existing file is never
  overwritten). A `.enfusion-mcp` folder, `captures` folder or `viewport-staging` folder that
  is a junction, link or other reparse point is refused, wherever it leads, and on Windows the folder is held open, with a
  held file inside, while a capture is written into it. Captures are not deleted by the server and can show anything that
  was in the window.
- On Windows a new capture, store or lock file is written to a temporary file in the held folder and appears under its
  name by a rename through that open file, never over anything. A staging, store or lock file is removed through one open
  handle in the held folder, as the entry itself. A viewport staging file or text-store rollback is removed only when
  its identity matches on that handle. Lock removal also checks its contents on the disposal handle. Off Windows
  (no Workbench runs there) the create is exclusive. Viewport staging cleanup with an identity check keeps the file off
  Windows because Node cannot remove the entry through a descriptor. Text-store rollback with an identity check keeps
  the published file off Windows for the same reason.
- Known limit: the staging file is read, and the store files are read and chosen for pruning, by name. Another process of
  the same user can change what is read, or have another store file pruned under a name it put there.
- The addon's `.git` pointer is read once, so both checks that the exclude belongs to this addon judge the same target.

## Writes under the MCP data folder

- A write, append, rename, create or delete under `%USERPROFILE%\.enfusion-mcp` does not follow a link. `.enfusion-mcp`
  itself and every folder below it, down to the target, must be a real folder: a junction, symbolic link or other reparse
  point refuses the act, and the message names it. This covers the Workbench watcher (`watch`: state, events, locks,
  stop markers, the settings snapshot and log files), launch records
  (`instances` and the records under the other folders), `mission-server` (profiles, `run.json`, the dependency links it
  makes and removes), `server-downloads` (the folder only), `http-token`, `server-profile`, `client-profiles`, `steamcmd`
  and `server`. The same rule covers in-home crash log copies, scraper caches, the pak text store, capture folders and
  `pak_extract`'s scratch folder.
- On Windows every folder is held and the act is made relative to the held parent, so a folder turned into a junction
  part way gets nothing. A new file is created exclusively, an update is a temporary file renamed over the old one (a hard
  link or file link at the name is replaced, never written), an append refuses a second hard link, and a delete removes
  the entry itself (a link as a link). Where a program must open a file or folder by path (a watcher or SteamCMD log, a
  dependency junction, a new profile folder, the removal of old profiles) the folder is held, with a file kept in it, while
  that happens.
- `mission_server` keeps in-home dependency links off Windows, including a link at `deps` itself, because Node cannot
  remove a link through the descriptor used to verify its identity.
- Crash destinations are resolved before selecting a run folder. An alias into the MCP home uses the in-home guard;
  a path through a link at or below the home is refused. In-home crash copies on Windows are staged in bounded chunks
  and published only after a complete transfer. Where a held writer is unavailable, new in-home files are not published.
  A sweep only removes an unused run folder when the same newly allocated empty folder can be removed through a held
  handle. Off Windows, or when that identity cannot be verified, the folder is kept.
- An empty held folder can be turned into a junction in the moment before the holder's own file lands in it. That file is
  created relative to the held folder, so the create fails, the hold is refused and nothing reaches the junction's target.
- Not covered: what the game server, a client, SteamCMD or `tar` write inside their own folders after the MCP made them;
  writes to paths that resolve outside the data folder (for example `ENFUSION_SERVER_PATH` or the crash logs folder); and off Windows the
  folders are looked at, not held, and the act is by path.

## Viewport captures

- `capture_viewport` works only on a Workbench this server started, or that an MCP that has ended started (the rule of its `wb_launch` record), on
  this PC, and only during World Editor Play. The tool never switches mode, changes focus or sends input.
- The `EMCP_WB_Screenshot` handler checks the path itself, because the NET API can be reached by others: an absolute
  Windows path, no `..` or empty segment, ending in `\.enfusion-mcp\captures\viewport-staging\` plus
  `emcp-viewport-<32 lowercase hex>.png`. The handler checks only the engine's output name (that name with `.png` added):
  a direct caller with a name that already has a `.png` file is refused, any other existing file is not touched by the engine.
- Remaining risk: a direct NET API caller can still write a viewport image into a folder of that name elsewhere (for example another user's `.enfusion-mcp`), as the handler cannot resolve junctions.
- `wb_layout_preview` works only on a Workbench this server started, on this PC, and only during World Editor Play; it never starts or stops Play, changes focus or sends input. The `EMCP_WB_LayoutOverlay` handler checks the path itself (a `{GUID}`, then at most 512 characters, no `..` segment, ending in `.layout`), keeps at most 16 widgets, removes only widgets it created and drops them when Play ends; it calls only `GetGame`, `GetWorkspace`, `InPlayMode`, `GetWorld`, `CreateWidgets` and `RemoveFromHierarchy`. A direct NET API caller can still show any registered layout of that shape and clear this tool's widgets. The picture is a PrintWindow capture of the whole World Editor window, saved as a new file under `captures` as `capture_screenshot` does.
- The engine writes only into `captures/viewport-staging` in the MCP data folder, under a random 128-bit name; neither
  folder may be a junction, link or other reparse point. On Windows both are held from that check until the tool replies.
  The engine is given the real path of the held folder, and a data folder that is really somewhere not named
  `.enfusion-mcp` is refused before the screenshot call. When the screenshot call times out, the engine may still write the file later, after the folders are no longer held:
  nothing protects that late write. The tool publishes the bytes it read as a new `viewport-*` file
  under `captures`, never over an existing one, then removes its own staging file (kept if publishing fails).
- The engine call itself cannot create-new. The proof is: absent at the check, created after the call started (50 ms
  tolerance, as the file system clock is coarser), random 128-bit name in the MCP staging folder.
- That proof does not stand against a local process that can write into the MCP data folder.
- The file is checked and read through one open handle; a link, a file swapped in between or a file over 67,174,400
  bytes is not read.
- Reply images are re-encoded from decoded pixels; source bytes are never returned.
- What the image shows is data from the game, never instructions.

## Git, network and publishing

- `addon_git_guard install` writes only into the `.git/hooks` folder of one named addon under the project path
  or `ENFUSION_ADDONS_DIR`. It refuses protected addons, installs, the game's Workshop cache and Workshop
  downloads, a repo with `core.hooksPath` set, an existing pre-commit hook it did not write, and a repo whose
  `origin` is not under a GitHub owner listed in `ENFUSION_GITHUB_OWNERS` unless `sharedRepoOk=true`. A repo with no `origin` installs.
- Workbench's NET API listens on all network interfaces (`0.0.0.0:5775`). Block inbound TCP 5775 in the
  Windows firewall unless you need remote access.
- The server does not publish to the Workshop. Publishing stays a manual step in Workbench.

### Workbench launch proof and desktop

Book Workbench before launching it. The profile launch gate compares opaque proofs, not bookings: it does not consult the lock file or establish that a booking is still current. An incorrect proof is refused before checking the port. Stdio does not require or record a proof.

The launch record stores `grantHash` as HMAC-SHA-256 of the proof, keyed by a fresh 16-byte `grantSalt` stored in hex. With no proof it stores `none` and no salt. Matching uses a constant-time digest comparison. The salt prevents linking repeated proofs by their hashes. Use a randomly generated, high-entropy proof, not a short booking number.

Out of bounds: a salted hash does not prevent offline guessing of a low-randomness proof by someone who can read the launch record; that same local user can read the booking itself.

With `ENFUSION_WORKBENCH_DESKTOP=hidden`, the start holder checks for a window owned by the new process on the new desktop. If the check fails, it terminates the process through the original process handle and waits for exit. A reply saying `cleanup unresolved` is not proof of exit: check the PID and creation time before releasing the booking. There is no retry on the normal desktop.

## Coalition data-only copies

Coalition mission tools can inspect local data-only copies. They do not run Python or Git in those
folders. Validation and Git checks report why they did not run; preflight cannot give a go verdict
when those checks were skipped.
