import { isolatedStoreSuite } from "./isolated-store-suite.js";

await isolatedStoreSuite(import.meta.url, () => import("./linked-entries.cases.js"));
