# Development

```bash
npm run dev             # run the server from source (tsx)
npm test                # vitest
npm run smoke           # build, then replay scripts/smoke/offline.json against dist over stdio (no Workbench, under 3 min)
                        # -- --env <file.json> server env; SMOKE_ADDON_DIR a scratch addon for the addon-target cases
                        # -- --live adds launch, edit, compile, Play and close on SMOKE_ADDON_DIR with SMOKE_WORLD
                        # it compiles before it opens the world: a script reload with a world open can hang Workbench
                        # a "pending" case names the row that fixes it and does not fail the run until that row lands
                        # a case: { tool, args, expect: "ok" | "error" | "any", match, not, ms, retry, row, pending }
                        # retry: a failed reply that matches it is asked for again until ms is over
npm run build           # compile to dist/ with the build stamp
                        # files of deleted sources stay in dist/ until npm run clean (only when no client uses this folder)
                        # the build refuses a dist/ that holds links
npm run scrape          # rebuild data/api from the local Workbench docs (scrape:remote uses the BI website)
npm run check:recipes   # check prefab recipes against the installed game
npm run tuning-server   # local web UI for vehicle tuning (port 5790)
```

On Windows, case-sensitive tests first try `fsutil` in a disposable fixture. If that fails, set
`EMCP_TEST_ACL_FALLBACK=1` for the Vitest run to try again under a new fixture parent with an ACL grant
for the current user. The grant applies only in the temp root owned by the test environment. The
fixture and its parent are removed after use. Without the opt-in, no ACL is changed.

## Vehicle tuning server

`npm run tuning-server` serves a page at `http://127.0.0.1:5790` for the wheeled vehicles under
`Prefabs/Vehicles` in one addon (`ENFUSION_PROJECT_PATH` plus `ENFUSION_TUNING_ADDON`). It is built for the
Reforger 1.9 vehicle data.

The addon defaults to `RoadForger`. Writing is on by default, and the server exits at startup when that addon fails the
write check (see below), for example because you have no `RoadForger` addon: set `ENFUSION_TUNING_ADDON` first.

| Setting | Default | Meaning |
|---|---|---|
| `ENFUSION_TUNING_ADDON` | `RoadForger` | Addon folder under `ENFUSION_PROJECT_PATH`, also in read-only mode. |
| `ENFUSION_TUNING_READONLY` | writing on | `1` turns writing off and skips the write check. |
| `ENFUSION_TUNING_PORT` | `5790` | Port on 127.0.0.1. |
| `ENFUSION_TUNING_POST_WRITE` | `rebuild` | What to ask of Workbench after a write: `rebuild` (rebuild the changed `.et`), `scripts` (reload scripts), `menu:A,B` (run that World Editor menu path) or `none` (write only). Unset or empty selects `rebuild`; any other unrecognised value acts as `scripts`. |

- **Reads:** the engine, the tyre model (`Pacejka2002` or `Pacejka94`), each axle's Tyre, Steering, Suspension,
  Wheel and Swaybar, and the differentials. Each value shows whether it is set in the vehicle's own `.et`,
  inherited (from a parent prefab, the vanilla original of the same file, or a `.conf`) or a template default.
  Vanilla data comes from `ENFUSION_EXTRACTED_PATH` when it is set, otherwise from the installed game's paks.
- **Draws:** Pacejka 2002 curves from the published Magic Formula (MF 5.2) and the Pacejka '94 curves, using the
  prefab's coefficients. How the game itself evaluates them is not verified.
- **Writes:** only inline overrides in the vehicle's own `.et`, never a `.conf`. Axles are matched by their ID
  and differentials by name. A value goes only into a block that already exists in that `.et`; if the block is
  missing, nothing is written and the page says to add the override in Workbench first. Text fields such as a
  differential's `Type` are shown, not written. Close the prefab in Workbench before you apply.
- With writing on, the server does not start for an addon the other writing tools refuse (one in the game or Tools install,
  a Workshop cache or download, `ENFUSION_FORBIDDEN_DIRS` or `ENFUSION_PROTECTED_ADDONS`, the projects folder itself, or a
  folder without a `.gproj`) and says why; point `ENFUSION_TUNING_ADDON` at your own addon.
  `ENFUSION_TUNING_READONLY=1` turns writing off and starts anyway. The server listens on 127.0.0.1 only. It answers 403 to any request
  whose Host is not `127.0.0.1` or `localhost` with its own port, and to any POST whose Origin is set and is not one of those
  two addresses (a request with no Origin passes).

## Source layout

```
src/
  tools/        one file per tool or tool family
  workbench/    NET API client and headless Workbench runner
  watchdog/     Workbench watcher process and its signals
  release/      git helpers and commit guard hooks
  pak/          .pak reader, resourceDatabase.rdb reader and the addon stack
  formats/      Enfusion text format parser and override engine
  scraper/      API docs scraper
  templates/    generators for scripts, prefabs, layouts, server.json
  prompts/      guided prompts
  resources/    MCP resources
mod/            Enforce handler scripts installed into Workbench addons
data/           API index, wiki, knowledge base, recipes, patterns
tests/          vitest
```
