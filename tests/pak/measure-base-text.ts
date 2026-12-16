import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { heavyTextFixture } from "./heavy-text-fixture.js";

const tree = process.argv[2];
if (!tree || homedir() === userInfo().homedir) throw Error("Supply the baseline tree and a disposable OS home");
const load = (path: string) => import(pathToFileURL(resolve(tree, path)).href);
const { makeLayer } = await load("src/pak/stack.ts");
const { layerText, scanText } = await load("src/pak/text-store.ts");
for (const store of [true, false]) {
  const fx = heavyTextFixture();
  const layer = makeLayer(fx.layer, 0);
  try {
    const start = performance.now();
    const text = store ? await layerText(layer, { dir: join(fx.layer.dir, "pak-text"), home: fx.layer.dir }) : await scanText(layer, /\.c$/i);
    const elapsed = performance.now() - start;
    if (text.paths.length !== 80 || elapsed <= 150 || (store && (text.source !== "built" || text.note))) throw Error("Not a cold build over 150 ms");
    console.log(`${store ? "layerText" : "scanText"}: ${elapsed.toFixed(1)} ms, ${text.text.length} bytes`);
  } finally { fx.dispose(); }
}
