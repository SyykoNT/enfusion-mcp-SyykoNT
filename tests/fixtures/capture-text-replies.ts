import { rmSync } from "../helpers/rm-tree.js";
import { buildScanFixture } from "./scan-fixture.js";
import { runReplies } from "./scan-replies.js";
import { withStdioServer } from "./stdio-server.js";

const baseline = process.argv[2];
if (!baseline) throw new Error("Pass the baseline source tree with its own installed dependencies");
const fx = buildScanFixture();
try {
  const replies = await withStdioServer(baseline, fx, runReplies);
  console.log(JSON.stringify(replies, null, 2).replace(/\u2013/g, "\\u2013").replace(/\u2014/g, "\\u2014"));
} finally {
  rmSync(fx.root, { recursive: true, force: true });
}
