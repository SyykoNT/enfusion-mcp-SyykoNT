import { isolatedStoreSuite } from "./isolated-store-suite.js";

await isolatedStoreSuite(import.meta.url, () => import("./scan-holder.cases.js"));
