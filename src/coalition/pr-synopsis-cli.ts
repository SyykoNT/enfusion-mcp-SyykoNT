import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { prSynopsis } from "./pr-synopsis.js";

export async function cli(args: string[], generate = prSynopsis) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      source: { type: "string" }, sha: { type: "string" }, author: { type: "string" }, json: { type: "boolean" },
    } });
    if (positionals.join(" ") !== "generate" || !values.source || !values.sha) throw new Error("Usage: generate --source <path> --sha <commit> [--author <login>] [--json]");
    const result = await generate({ mode: "generate", source: values.source, sha: values.sha,
      prJson: { body: "", title: "", author: { login: values.author ?? "" } } });
    console.log(values.json ? JSON.stringify(result) : result.reason ?? result.summary);
    return result.built ? 0 : 1;
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await cli(process.argv.slice(2));
