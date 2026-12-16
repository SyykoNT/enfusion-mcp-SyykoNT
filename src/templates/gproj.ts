import { createNode, serialize } from "../formats/enfusion-text.js";
import { generateGuid } from "../formats/guid.js";

export interface GprojOptions {
  name: string;
  title?: string;
  guid?: string;
  dependencies?: string[];
}

const BASE_GAME_GUID = "58D0FB3206B6F859";

export function generateGproj(opts: GprojOptions): string {
  const guid = opts.guid ?? generateGuid();
  const title = opts.title ?? opts.name;

  const deps = new Set<string>([BASE_GAME_GUID]);
  if (opts.dependencies) {
    for (const d of opts.dependencies) deps.add(d);
  }

  const root = createNode("GameProject", {
    properties: [
      { key: "ID", value: opts.name },
      { key: "GUID", value: guid },
      { key: "TITLE", value: title },
    ],
    children: [
      createNode("Dependencies", {
        values: [...deps],
      }),
    ],
  });

  const pcConfig = createNode("GameProjectConfig", { id: "PC" });
  const headlessConfig = createNode("GameProjectConfig", { id: "HEADLESS" });

  root.children.push(
    createNode("Configurations", {
      children: [pcConfig, headlessConfig],
    })
  );

  return serialize(root);
}
