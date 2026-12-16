# Array edit check

`AR1_ArrayEditCheck.c` runs the real functions of `EMCP_WB_ArrayEdit` (float precision, full-array compare, item text,
path parsing (also through `BuildPathEntries` and `ParseSegment`), object snapshots on real containers, the declared bool or int element type, type names, the physical file)
inside Workbench. It writes nothing. The `AR1CHECK INFO` lines show what the engine reported.

1. In a disposable test addon, put this file and the whole `mod/Scripts/WorkbenchGame/EnfusionMCP/` folder under
   `Scripts/WorkbenchGame/`.
2. Run Workbench headless on a booked lane, with the working folder set to the game folder:

   ```
   <lane Workbench exe> -gproj <test addon>\addon.gproj -addonsDir <folder of test addons> -wbModule=ResourceManager -plugin=AR1_ArrayEditCheck -noThrow -exitAfterInit
   ```

3. In that run's `console.log`, search `AR1CHECK`. Pass means no `FAIL` line, `AR1CHECK END failed=0` and no
   `Virtual Machine Exception` line anywhere in that `console.log` (a case can print `PASS` after raising one, and
   without `-noThrow` it opens a dialog that blocks the NET API). A script compile error means the handlers did not
   load: the run proves nothing then.
