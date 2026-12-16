# COALITION mission making (optional)

This is an unofficial companion. It is not endorsed by COALITION.

> **Only for COALITION missions.** The tools in this part are for missions built on COALITION's framework (CRF) and COALITION-Lobby. If you make missions for other communities or servers, you can skip this whole part: it does not change how any other tool works, and these tools stay off unless you turn them on.
>
> The COALITION mission-making tools are off by default. To make missions for the COALITION community, ask your agent to enable COALITION mission making. Setting `ENFUSION_COALITION_TOOLS` to `on` in this server's MCP config makes the tools below eligible after restart. `ENFUSION_TOOLSET` and `ENFUSION_TOOLS` can still leave them out; check `tools/list` for the session.
>
> Once they are on, `server_params` prints COALITION's settings, including `-addons "COALITIONFramework"`, if it is called. For a mission of your own, use `mission_server` (in [Tools](TOOLS.md#build-and-test)).

Set up your local repo of CRF via GitHub according to the Coalition Mission Making Guide found here:
https://www.coalitiongroup.net/mission-making-guide

Then run `coalition_doctor` to check your setup against the guide.

`mission_git` with `fetch: true` updates Git refs in the CRF clone. `mission_validate`, including when run by `mission_preflight`, runs code from the CRF clone. This server does not restrict that code to read-only access. Only `coalition_pr_synopsis` in `apply-pr` mode edits a live PR; run it only when the user has said go for that PR in this conversation.

## Tools

| Tool | Purpose |
|---|---|
| `coalition_doctor` | Checks this PC against the guide's Tools Setup, each row with its state and the guide's fix: Arma Reforger Tools and Server, Git with its user name and commit email, GitHub Desktop installed (the sign-in is not checked), the server mods downloaded in the game, the Workbench mods link and its check, the Projects folder, the CRF clone, its release branch and your mission branch, updating from release, opening the framework project, the `enfusion://` protocol; plus this server's own setup (Python 3.11+, COALITION-Lobby, `ENFUSION_PROJECT_PATH`, `ENFUSION_PROTECTED_ADDONS`, handler files git-ignored). Writes nothing and never fetches |
| `mission_inspect` | Per-side readiness report for a mission world from its saved layers: slots, spawn points, safestart and forward-deploy zones, markers, MSPs, vehicle spawners and depots; entity names the mission's components refer to, checked against the world with near-miss suggestions; Task Creator entries; and rule checks from the guide |
| `mission_validate` | Runs CRF's mission checks on one mission world or on the worlds a branch changes, with the Lobby clone from `lobbyPath` or beside CRF. By default it runs QA (`validate_mission.py`) and synopsis (`mission_synopsis.py`). Select `resources` in `checks` to run `validate_resources.py`. It returns failures, warnings, the pull request title and check ticks CI would set, and the synopsis |
| `gearscript_inspect` | What each role in a gearscript spawns with, by the rules of COALITION-Lobby's gear manager: weapons, magazines, clothing, items and radios; lists what the gear manager skips, and with `usedBy` which missions use the gearscript |
| `mission_names` | The guide's five mission names (branch, world file, mission `.conf`, in-game name, pull request title): `build` makes them, `check` compares a world, its `.conf` and the CRF branch with the rules |
| `server_params` | The settings for Workbench's Dedicated Server Tool as the guide fills them, with your real folders: the Params line, the mission header `.conf` for a world, and the Diag server and client executables |
| `mission_git` | Branch and change report for a mission branch: the branch (warns unless `mission/<name>`), commits ahead and behind `origin/release` as of the last fetch, changed files by kind, and warnings for handler files, files outside the mission folders, a world without a `.conf` or the reverse, and new resources without a `.meta` |
| `coalition_pr_synopsis` | Generates the Mission PR synopsis in temporary clones. `verify-pr` compares a PR to the generated blocks and its workflow run. `apply-pr` edits the live PR and requires approval for that PR and the exact confirmation `apply-pr <number>` |
| `mission_pr_draft` | Drafts the hand-filled parts of CRF's mission pull request template from the mission files: a side, faction and role line per slotted side, assets per side, objectives, a testing note from an identifiable log for the attached Workbench or an eligible recorded run, and mods added to `addon.gproj`; lists what it could not fill. Returns text only |
| `mission_preflight` | One go or no-go before you push a mission branch: runs `mission_git`, `mission_names check`, `mission_validate` with all three checks and the `mission_inspect` rules when their prerequisites are met. With `run` naming a Workbench run of this session, it reads that run's log; without `run` it lists this session's runs and marks the log row not run. If the named run is still open, was started by this server and has this CRF checkout loaded, it reloads that run's scripts once to check they compile. It then prints the guide's Before You Submit and pull request checklists with each row marked pass, FAIL, warn, not run, in game or you |
| `mission_test_addon` | Creates a separate test-only addon with self-check, probe and synthetic-load hooks. Give it a new `name` and an existing absolute `parentDir` outside the mission. Optionally give `missionClass` for a stub override. It creates files only; it does not mount the addon or start a test |

For `mission_pr_draft`, without an HTTP profile the server can also match a Workbench it did not start by the
listener's start time if there is no launch record and the match is unambiguous. An HTTP profile does not
use that fallback. `mission_preflight` reads only a named run of this session and does not use that fallback.
Neither report simply picks the newest log.

## Where the tools find CRF and COALITION-Lobby

| Copy | Looked for, in this order |
|---|---|
| CRF | the `crfPath` argument; a clone in the project path (`ENFUSION_DEFAULT_MOD` first); the guide's folder, `Documents\My Games\ArmaReforgerWorkbench\Projects\Coalition-Reforger-Framework`; the Workshop download |
| COALITION-Lobby | the `lobbyPath` argument; a `COALITION-Lobby` clone beside CRF; the Workshop download |

- In automatic mode a clone takes priority over the Workshop download. `source: "workshop"` uses downloads
  instead. The lookup uses `Tools/Validation/validate_mission.py` to recognize a CRF folder, not to verify its
  origin.
- For `mission_inspect`, `gearscript_inspect`, `mission_validate`, `mission_preflight` and `mission_git`,
  `crfPath` and `lobbyPath` can name local copies outside the project path and the guide's `Projects`
  folder if their `addon.gproj` has the matching GUID. These are data-only copies, except for registered
  worktrees of trusted CRF clones and their named Lobby sibling. Validation needs a trusted CRF with
  `Tools/Validation/validate_mission.py` and a trusted Lobby. With no `lobbyPath`, these tools check
  `COALITION-Lobby` for the Lobby GUID, or look for a unique GUID match if that folder is absent.
- The Workshop downloads are read from `ENFUSION_WORKSHOP_PATH`. Set it if your game profile is not in the
  default place. Documents is taken from the Windows shell folder, so a Documents folder on OneDrive or moved
  elsewhere is found.
- `mission_inspect` and `gearscript_inspect` take `source`: `clone` reads only clones, `workshop` only the
  Workshop downloads (what servers run). `source: "workshop"` refuses `crfPath` and `lobbyPath`, since those
  name clones. Each reply of these two tools and of `mission_names` names the copies it read, for example
  `CRF: clone <branch> <hash>` or `Lobby: Workshop <version>`.
- Without a CRF or Lobby copy, these tools answer in words that name what is missing, and show no stack
  trace.

## What each tool needs

| Tool | Needs |
|---|---|
| `mission_inspect`, `gearscript_inspect`, `mission_names` | CRF and COALITION-Lobby as clones or Workshop downloads. `mission_names check` compares the CRF branch only for a clone |
| `mission_validate` | A CRF clone with a COALITION-Lobby clone beside it, and Python 3.11 or later. CRF's checks are Python scripts that only a clone has, and they read the Lobby folder: `mission_synopsis.py` stops without it, and the other two skip the Lobby's checks. With only a Workshop copy it says why and runs nothing |
| `mission_git` | A CRF clone: it reads the branch with git |
| `coalition_pr_synopsis` | Git, Python, network access and an authenticated GitHub CLI for PR modes. The generate CLI accepts a local source: `node dist/coalition/pr-synopsis-cli.js generate --source <path> --sha <commit> --json` |
| `mission_pr_draft` | A CRF clone to find the changed world and the added mods. Given `world`, it drafts the rest from clones or Workshop downloads and lists the mods part as not filled |
| `mission_preflight` | Clones or Workshop downloads. Each step it cannot run, such as `mission_git` without a CRF clone or `mission_validate` without both clones, is marked not run with the reason |
| `coalition_doctor` | Nothing: it reports what it finds, and what is missing |
| `server_params` | No CRF or Lobby copy; `projectsFolder` and `modsFolder` override the guide's folders |

Python is needed for `coalition_pr_synopsis` and `mission_validate` (and `coalition_doctor` reports whether you have it). Set `ENFUSION_PYTHON` to the `python.exe` to use; otherwise the server tries `py -3`, then `python`, then `python3`, and takes the first that is 3.11 or later.

## Check, fix or preview the game border

Use `mission_border` with `action: "check"` and one of `world`, `layer` or `points`. Give `mapSize` as the square width or `[X, Z]` in metres. The tool assumes the map starts at `(0, 0)`. It checks the saved border, reports each rule and warns if the Lobby code differs from the version used to check the rules. Nothing is written. The tool does not check safestart polygons, follow prefab ancestry or verify the in-game shading.

Unlike the standalone Python checker, this tool accepts bare `[X, Z]` points (placement rule R1 is then incomplete), leaves R3 incomplete without a map size unless it can prove a failure, and refuses the overall result if any layer is malformed or unreadable. It accepts up to seven integer digits, nine normalized fractional places and exponents from -9 to 9. It also explicitly flags a bridge along the map frame.

`action: "fix"` returns proposed points and the rule results for those points. It drops adjacent points closer than 0.1 m (including the closing pair), corrects the winding, and rotates the start toward the southwest. With a map size, it also clamps the points to a 50 m inset, then removes any resulting duplicates. It does not change placement fields or write the points back. Pairs under 10 m are still warnings.

`action: "render"` requires `mapSize` and returns an SVG as a second text item. It follows the Lobby's filter: for consecutive points closer than 0.1 m it drops the earlier one and does not test the closing pair. The SVG shows the filtered border in red and the 50 m inset when the map is large enough. **PREVIEW, NOT PROOF**: it uses an even-odd fill, not a verified engine fill rule. It omits the screen-space cull and pixel nudge. Check the shading in game on both sides and at both zooms.

For `fix` or `render`, if the source contains multiple borders, run `check` to find the IDs and pass one as `borderId`.

`action: "draw"` starts a frame-only draft in a local browser page. Supply `mapSize` and optionally a world, layer, or point list. A world or layer can show mission key points as well as the saved border; use a single-border source. Open the returned URL on this PC. It includes a private session token, so do not share it. Click to add corners, drag to move them, and select a corner and press Delete to remove it. The page shows the rules and an optional shading preview, not proof of the in-game result. With fewer than three corners it shows an unfinished draft instead of rule results.

Call `draw` again with the returned `session` token to read the current corners, or add `close: true` to stop the page. The tool never opens the browser or writes corners back to the mission. Drafts end after 60 minutes idle or when the tool process exits. There is no terrain picture.

## The Workbench addons link

The guide links `Documents\My Games\ArmaReforgerWorkbench\addons` to the game's Workshop cache. With
`ENFUSION_PROJECT_PATH` unset that folder is the default project path, and because it resolves into the Workshop
cache, tools refuse to write there. `wb_launch` without `gprojPath`, for example, answers:

> Refused: ...\Documents\My Games\ArmaReforgerWorkbench\addons\EnfusionMCP is inside ...\Documents\My
> Games\ArmaReforger\addons (game or Tools install, Workshop cache, or ENFUSION_FORBIDDEN_DIRS); wb_launch would
> copy handler scripts into it. Pass the .gproj of an addon of your own.

Where the junction cannot be made (Documents on OneDrive), mods copied into that folder by hand are Workshop
downloads (they hold `ServerData.json`), and writes into them are refused as well. That guard applies to the server's own guarded file writes,
not to the scripts run by `mission_validate`. No mission tool needs to write to the Workshop cache. To write, name an addon of your own with `gprojPath` or `projectPath`.

## Safety notes for these tools

- `mission_validate`, and `mission_preflight` through it, run the Python scripts of the CRF clone in place
  (`python -I -B -X utf8`). The wrapper does not pass the scripts' output-file options. Neither that nor
  the Python flags prevent scripts from writing. Run validation only with a clone you trust.
- `mission_preflight` with `run` reloads that Workbench run's scripts once (a live `script_check`) if the run is
  still open, was started by this server and has this CRF checkout loaded. It does not reload without `run`,
  for a finished run, or under an HTTP profile.
- `mission_git` with `fetch: true` runs `git fetch origin release` in the CRF clone, which updates Git refs.
  Without that flag the `mission_git` wrapper does not fetch. The wrappers for `mission_git`, `mission_pr_draft`
  and `mission_preflight` do not commit, push or post; the `mission_pr_draft` and `mission_preflight` wrappers
  do not fetch. This describes the wrapper commands, not the behavior of clone scripts.
