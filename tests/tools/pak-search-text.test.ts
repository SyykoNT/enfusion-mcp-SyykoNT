import { isolatedStoreSuite } from "../pak/isolated-store-suite.js";

await isolatedStoreSuite(import.meta.url, () => import("./pak-search-text.cases.js"));
