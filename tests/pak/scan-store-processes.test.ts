import { isolatedStoreSuite } from "./isolated-store-suite.js";

await isolatedStoreSuite(import.meta.url, () => import("./scan-store-processes.cases.js"));
