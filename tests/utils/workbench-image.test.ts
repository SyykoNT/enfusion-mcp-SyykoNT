import { describe, expect, it, vi } from "vitest";
import { findPids } from "../../src/utils/process.js";
import { STOCK_WORKBENCH_EXE, findWorkbenchPids, isWorkbenchCmd, workbenchImages } from "../../src/utils/workbench-image.js";

vi.mock("../../src/utils/process.js", () => ({ findPids: vi.fn(() => [] as number[]) }));

const STOCK = "ArmaReforgerWorkbenchSteamDiag.exe";
const W2 = "D:\\example\\Workbench Lanes\\W2\\ExampleWorkbench.exe";
const lanes = { workbenchLaneExes: [W2] };

describe("workbenchImages", () => {
  it.each([undefined, {}, { workbenchLaneExes: [] }])("is the stock image only with %j", (config) => {
    expect(STOCK_WORKBENCH_EXE).toBe(STOCK);
    expect(workbenchImages(config)).toEqual([STOCK]);
  });

  it("adds the file name of every lanes-file exe, backslash or slash", () => {
    expect(workbenchImages(lanes)).toEqual([STOCK, "ExampleWorkbench.exe"]);
    expect(workbenchImages({ workbenchLaneExes: ["C:/lanes/W3/LaneW3Workbench.exe"] })).toEqual([STOCK, "LaneW3Workbench.exe"]);
  });

  it("lists each name once whatever its case, stock first, and drops a path with no file name", () => {
    expect(workbenchImages({ workbenchLaneExes: [W2, "X:\\a\\" + STOCK.toUpperCase(), "X:\\b\\exampleworkbench.EXE", "\\"] })).toEqual([STOCK, "ExampleWorkbench.exe"]);
  });
});

describe("isWorkbenchCmd", () => {
  it.each([
    `"C:\\Program Files (x86)\\Steam\\steamapps\\common\\Arma Reforger Tools\\Workbench\\${STOCK}" -gproj x`,
    `C:\\tools\\${STOCK} -gproj x`,
    STOCK,
    `"C:/tools/${STOCK.toLowerCase()}"`,
    `"${W2}" -gproj x`,
    "d:/example/lanes/EXAMPLEWORKBENCH.EXE",
    `C:\\Program Files (x86)\\Steam\\steamapps\\common\\Arma Reforger Tools\\Workbench\\${STOCK} -gproj x`,
    "D:\\example\\Workbench Lanes\\Lane W2\\ExampleWorkbench.EXE -gproj x",
    `"D:\\example\\tools\\ExampleWorkbench.exe"`,
  ])("true for %s", (cmd) => expect(isWorkbenchCmd(cmd, lanes)).toBe(true));

  it.each([
    undefined,
    "",
    "   ",
    `notepad.exe "C:\\tools\\${STOCK}"`,
    `cmd /c ${STOCK}`,
    `C:\\Tools X\\node.exe C:\\x\\${STOCK}`,
    "node.exe dist/watchdog/wb-watch.js --pid 1",
    `X${STOCK} -gproj x`,
    `"C:\\tools\\${STOCK}.bak"`,
    `"D:\\example\\tools\\ExampleWorkbench.exe".bak`,
  ])("false for %j", (cmd) => expect(isWorkbenchCmd(cmd, lanes)).toBe(false));

  it.each([
    ["a Kelvin sign in a lane copy name", "D:\\example\\lanes\\ExampleWor\u212Abench.exe -gproj x", lanes],
    ["a Kelvin sign in the stock name, no lanes", `"C:\\tools\\ArmaReforgerWor\u212AbenchSteamDiag.exe"`, undefined],
    ["a fullwidth letter", "D:\\example\\lanes\\\uFF25xampleWorkbench.exe", lanes],
  ])("false for a non-ASCII file name: %s", (_name, cmd, config) => expect(isWorkbenchCmd(cmd, config)).toBe(false));

  it("reads past a line separator in a folder name", () => {
    expect(isWorkbenchCmd(`C:\\a\u2028b\\${STOCK} -gproj x`)).toBe(true);
  });

  it("matches a lane copy under a folder holding a replacement character", () => {
    expect(isWorkbenchCmd(`"D:\\example\\caf\uFFFD tools\\ExampleWorkbench.exe" -gproj x`, lanes)).toBe(true);
    expect(isWorkbenchCmd("D:\\example\\caf\uFFFD tools\\ExampleWorkbench.exe -gproj x", lanes)).toBe(true);
  });

  it("knows a lane copy only through the lanes file", () => {
    expect(isWorkbenchCmd(`"${W2}" -gproj x`)).toBe(false);
    expect(isWorkbenchCmd(`"${W2}" -gproj x`, { workbenchLaneExes: ["X:\\other.exe"] })).toBe(false);
  });
});

describe("a Workbench named only by the lanes file", () => {
  const WB2 = "D:\\WB2\\MyWorkbench.exe";
  const named = { workbenchLaneExes: [WB2] };

  it("is in the images, matches its command line and has its PIDs found", () => {
    expect(workbenchImages(named)).toEqual([STOCK, "MyWorkbench.exe"]);
    expect(isWorkbenchCmd(`"${WB2}" -gproj x`, named)).toBe(true);
    vi.mocked(findPids).mockClear().mockImplementation((image) => (image === "MyWorkbench.exe" ? [42] : []));
    expect(findWorkbenchPids(named)).toEqual([42]);
  });

  it("with the stock name in another case is one image, asked for and recognised once", () => {
    const same = { workbenchLaneExes: ["D:\\WB2\\" + STOCK.toLowerCase()] };
    expect(workbenchImages(same)).toEqual([STOCK]);
    expect(isWorkbenchCmd(`"D:\\WB2\\${STOCK.toLowerCase()}" -gproj x`, same)).toBe(true);
    vi.mocked(findPids).mockClear().mockReturnValue([42]);
    expect(findWorkbenchPids(same)).toEqual([42]);
    expect(vi.mocked(findPids).mock.calls).toEqual([[STOCK]]);
    vi.mocked(findPids).mockClear().mockReturnValue([]);
  });
});

describe("findWorkbenchPids", () => {
  it("asks once per image and returns the union, each PID once, in order of first appearance", () => {
    vi.mocked(findPids).mockImplementation((image) => (image === STOCK ? [5, 3] : [3, 9]));
    expect(findWorkbenchPids(lanes)).toEqual([5, 3, 9]);
    expect(vi.mocked(findPids).mock.calls).toEqual([[STOCK], ["ExampleWorkbench.exe"]]);
  });

  it("makes the one stock call without a config", () => {
    vi.mocked(findPids).mockClear().mockReturnValue([]);
    expect(findWorkbenchPids()).toEqual([]);
    expect(vi.mocked(findPids).mock.calls).toEqual([[STOCK]]);
  });
});
