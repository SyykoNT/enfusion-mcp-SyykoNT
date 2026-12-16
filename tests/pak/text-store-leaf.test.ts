import { isolatedStoreSuite } from "./isolated-store-suite.js";

await isolatedStoreSuite(import.meta.url, () => import("./text-store-leaf.cases.js"));
