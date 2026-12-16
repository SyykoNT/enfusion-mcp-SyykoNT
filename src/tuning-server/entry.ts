import type { Server } from "node:http";
import type { Config } from "../config.js";
import { WorkbenchClient, inInvocation } from "../workbench/client.js";
import { notifyFailure, reloadScripts } from "../tools/wb-reload.js";
import { createTuningServer } from "./server.js";

const CALL_OPTS = { timeout: 8000 } as const;

export function tuningEntry(
  config: Config,
  wbClient: WorkbenchClient,
  addon: { name: string; path: string },
  allowWrite: boolean,
  postWrite: string,
  readBase?: (rel: string) => string | null
): Server {
  async function notifyWorkbench(relPath: string): Promise<string | null> {
    if (postWrite === "none") return null;

    try {
      let result: Record<string, unknown>;

      if (postWrite.startsWith("menu:")) {
        const menuPath = postWrite.slice("menu:".length);
        result = await wbClient.call("EMCP_WB_ExecuteAction", { menuPath }, CALL_OPTS);
      } else if (postWrite === "rebuild") {
        const wbPath = `$${addon.name}:${relPath}`;
        result = await wbClient.call("EMCP_WB_Resources", { action: "rebuild", path: wbPath }, CALL_OPTS);
      } else {
        return `Workbench [scripts]: ReloadScripts answered Ok. ${await reloadScripts(wbClient)}`;
      }

      const msg = typeof result.message === "string" ? result.message : JSON.stringify(result);
      return `Workbench [${postWrite}]: ${msg}`;
    } catch (e) {
      return notifyFailure(e);
    }
  }

  const server = createTuningServer(config, addon.path, config.extractedPath, allowWrite, notifyWorkbench, readBase);
  const handlers = server.listeners("request");
  server.removeAllListeners("request");
  server.on("request", (req, res) =>
    inInvocation(() => {
      for (const handle of handlers) handle.call(server, req, res);
    }, wbClient)
  );
  return server;
}
