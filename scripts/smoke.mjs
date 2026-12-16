import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

export function fill(value, dir, world) {
  const addonDir = dir && path.resolve(dir);
  const values = {
    $ADDON_DIR: addonDir, $ADDON: addonDir && path.basename(addonDir),
    $WORLD_FILE: addonDir && world && path.join(addonDir, world), $WORLD: world,
  };
  let missing = false;
  const walk = (v, regex) => {
    if (typeof v === "string") {
      return v.replace(/\$(ADDON_DIR|ADDON|WORLD_FILE|WORLD)/g, (key) => {
        if (!values[key]) missing = true;
        return regex ? String(values[key]).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\\|\//g, "[\\\\/]").replace(/[a-z]/gi, (l) => `[${l.toLowerCase()}${l.toUpperCase()}]`) : values[key];
      });
    }
    if (Array.isArray(v)) return v.map((e) => walk(e, regex));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, e]) => [k, walk(e, regex)]));
    return v;
  };
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, k === "match" || k === "not")]));
  return missing ? undefined : out;
}

const heldPort = () =>
  new Promise((done, fail) => {
    const s = net.createServer((c) => c.destroy()).on("error", fail).listen(0, "127.0.0.1", () => done(s));
  });

export function liveRefusal(env, only) {
  if (only) return "--live runs its whole sequence: drop --only";
  const missing = ["SMOKE_ADDON_DIR", "SMOKE_WORLD"].filter((k) => !env[k]);
  if (missing.length) return `--live needs ${missing.join(" and ")}`;
  const world = path.relative(env.SMOKE_ADDON_DIR, path.resolve(env.SMOKE_ADDON_DIR, env.SMOKE_WORLD));
  return path.isAbsolute(env.SMOKE_WORLD) || path.isAbsolute(world) || world.startsWith("..") ? "SMOKE_WORLD must be a path inside SMOKE_ADDON_DIR" : undefined;
}

export const afterLiveFailure = (failed, launched) =>
  launched && !failed.args?.force ? [{ tool: "wb_close", args: { save: false, force: true }, ms: 60000 }] : [];

export function check(c, reply, ms) {
  const problems = [];
  const text = (reply.content ?? []).map((p) => (p.type === "text" ? p.text : `[${p.type}]`)).join("\n");
  const want = c.expect ?? "ok";
  if (reply.threw) return { problems: ["the call itself failed"], text };
  if (want === "ok" && reply.isError) problems.push("expected success, got an error");
  if (want === "error" && !reply.isError) problems.push("expected an error, got success");
  if (c.match && !new RegExp(c.match, "m").test(text)) problems.push(`reply does not match /${c.match}/`);
  if (c.not && new RegExp(c.not, "m").test(text)) problems.push(`reply matches /${c.not}/`);
  if (ms > (c.ms ?? 30_000)) problems.push(`took ${ms} ms, limit ${c.ms ?? 30_000}`);
  return { problems, text };
}

export const again = (c, problems, text, ms) => !!c.retry && problems.length > 0 && ms < (c.ms ?? 30_000) && new RegExp(c.retry).test(text);

async function main(argv) {
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const live = argv.includes("--live");
  const only = opt("--only");
  const envFile = opt("--env");
  const extra = envFile ? JSON.parse(readFileSync(envFile, "utf8").replace(/^\uFEFF/, "")) : {};
  const env = { ...process.env, ...extra };
  delete env.ENFUSION_HTTP_PORT;
  const refused = live && liveRefusal(env, only);
  if (refused) throw new Error(refused);
  const load = (file) => JSON.parse(readFileSync(path.join(here, "smoke", file), "utf8"));
  const offline = load("offline.json").filter((c) => !only || c.tool === only);
  if (!offline.length) throw new Error(`no smoke case for --only ${only}`);
  const addonDir = env.SMOKE_ADDON_DIR;

  const sdk = (p) => import(pathToFileURL(path.join(root, "node_modules/@modelcontextprotocol/sdk/dist/esm", p)).href);
  const { Client } = await sdk("client/index.js");
  const { StdioClientTransport } = await sdk("client/stdio.js");

  const started = Date.now();
  let stderr = "", client, tools;
  const start = async (serverEnv) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist", "index.js")], env: serverEnv, stderr: "pipe" });
    transport.stderr?.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
    client = new Client({ name: "smoke", version: "0" });
    await client.connect(transport);
    tools = new Set((await client.listTools()).tools.map((t) => t.name));
  };

  let failed = 0, passed = 0, skipped = 0, pending = 0;
  const run = async (raw) => {
    if (raw.sleep) return new Promise((r) => setTimeout(() => r(true), raw.sleep));
    const c = fill(raw, addonDir, env.SMOKE_WORLD);
    const label = `${raw.tool} ${JSON.stringify(raw.args ?? {})}`;
    if (c === undefined) {
      skipped++;
      console.log(`SKIP ${label} (set SMOKE_ADDON_DIR)`);
      return true;
    }
    const tag = c.row ? ` [${c.row}]` : "";
    if (!tools.has(c.tool)) {
      c.pending ? pending++ : failed++;
      console.log(`${c.pending ? "PEND" : "FAIL"}${tag} ${label}: tool not registered`);
      return false;
    }
    let reply, ms, problems, text;
    const t0 = Date.now();
    do {
      try {
        reply = await client.callTool({ name: c.tool, arguments: c.args ?? {} }, undefined, { timeout: Math.max(c.ms ?? 30_000, 30_000) + 5_000 });
      } catch (e) {
        reply = { threw: true, content: [{ type: "text", text: e.message }] };
      }
      ms = Date.now() - t0;
      ({ problems, text } = check(c, reply, ms));
    } while (again(c, problems, text, ms));
    if (!problems.length && c.pending) console.log(`NOW PASSES${tag} ${label}: drop "pending" from this case`);
    if (!problems.length) {
      passed++;
      if (!c.pending) console.log(`ok   ${label} (${ms} ms)`);
      return true;
    }
    const why = `${problems.join("; ")}\n       reply: ${text.replace(/\s+/g, " ").slice(0, 300)}`;
    if (c.pending) {
      pending++;
      console.log(`PEND${tag} ${label}: ${why}`);
    } else {
      failed++;
      console.log(`FAIL${tag} ${label}: ${why}`);
    }
    return false;
  };
  const held = await heldPort();
  const isolated = { ...env, ENFUSION_WB_AUTOWATCH: "off", ENFUSION_WORKSHOP_PUBLISH: "0", ENFUSION_WORKBENCH_HOST: "127.0.0.1", ENFUSION_WORKBENCH_PORT: String(held.address().port) };
  delete isolated.ENFUSION_WORKBENCH_LANE;
  delete isolated.ENFUSION_LANES_FILE;
  await start(isolated);
  for (const c of offline) await run(c);
  await client.close();
  held.close();
  if (live && failed) console.log("live cases not run: an offline case failed");
  else if (live) {
    await start(env);
    let rest = load("live.json"), launched = false;
    while (rest.length) {
      const c = rest.shift();
      const ok = await run(c);
      if (c.tool === "wb_launch") launched = ok;
      if (c.tool === "wb_close" && ok) launched = false;
      if (!ok) rest = afterLiveFailure(c, launched);
    }
    await client.close();
  }
  if (only && skipped && !passed && !failed && !pending) throw new Error(`every --only ${only} case was skipped: set SMOKE_ADDON_DIR`);
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\nsmoke${live ? " --live" : ""}: ${passed} passed, ${failed} failed, ${pending} pending, ${skipped} skipped in ${secs} s`);
  if (failed && stderr) console.log(`server stderr (tail):\n${stderr}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.error(e);
    process.exit(1);
  });
}
