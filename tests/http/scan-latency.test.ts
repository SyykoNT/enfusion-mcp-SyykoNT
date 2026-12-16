import { isolatedStoreSuite } from "../pak/isolated-store-suite.js";

await isolatedStoreSuite(import.meta.url, () => import("./scan-latency.cases.js"));
