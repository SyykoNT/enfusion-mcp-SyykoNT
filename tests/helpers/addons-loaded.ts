type Logwatch = typeof import("../../src/utils/logwatch.js");

export const addonsLoaded = async (orig: () => Promise<Logwatch>, stubbed = () => true): Promise<Logwatch> => {
  const m = await orig();
  return {
    ...m,
    waitFor: (o) => stubbed() && o.patterns[0]?.name === "loaded"
      ? Promise.resolve({ status: "matched", file: null, matched: [], fatal: [], cursor: 0, elapsedSec: 0, linesRead: 0 })
      : m.waitFor(o),
  };
};
