import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import { buildStack, looseDirs, pathOfGuid, vfsOf, type Layer } from "../pak/stack.js";
import { ownRun } from "../workbench/cli.js";
import { containsReal, findGproj, holds } from "../utils/game-paths.js";
import { realSpellingOf } from "../utils/safe-path.js";
import { readAudioFile } from "./model.js";

export function checkAudioPath(value: string): string {
  if (/[\\:\x00-\x1f]/.test(value) || value.split("/").some((part) =>
    !part || /[ .]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error("Expected a relative resource path with / separators and no traversal");
  }
  return value;
}

const braced = /^\{([0-9a-f]{16})\}(.*)$/is;
const bare = /^[0-9a-f]{16}$/i;
export function audioReference(value: string) {
  const match = braced.exec(value);
  if (match) return {
    guid: match[1].toUpperCase(), path: match[2] ? checkAudioPath(match[2]) : undefined,
    form: match[2] ? "guid-path" : "braced-guid",
  };
  if (bare.test(value)) return { guid: value.toUpperCase(), form: "bare-guid" };
  return { path: checkAudioPath(value), form: "path" };
}

function inLayer(layer: Layer, resource: string): string | undefined {
  const full = path.join(layer.root, resource);
  const root = realpathSync.native(layer.root);
  try {
    const real = realpathSync.native(full);
    if (!containsReal(root, real, path)) throw new Error("resource leaves its layer through a link");
    return statSync(real).isFile() ? real : undefined;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    if (!containsReal(root, realSpellingOf(full), path)) throw new Error("resource leaves its layer through a link");
    for (let part = full; part !== layer.root && part !== path.dirname(part); part = path.dirname(part)) {
      const entry = lstatSync(part, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) realpathSync.native(part);
      if (entry) break;
    }
    return undefined;
  }
}

export function audioReader(config: Config, options: { modName?: string; projectPath?: string }) {
  const { modName, projectPath } = options;
  if (modName !== undefined && projectPath !== undefined) throw new Error("Use modName or projectPath, not both");
  let target = "vanilla";
  const roots = looseDirs(config);
  if (projectPath !== undefined) {
    const allowed = [...roots, config.workshopPath, path.join(config.gamePath, "addons")];
    if (!projectPath || !allowed.some((root) => root && holds(root, projectPath))) throw new Error("projectPath is outside the configured addon roots");
    const gproj = findGproj(projectPath);
    if (!gproj || !containsReal(realpathSync.native(projectPath), realpathSync.native(gproj), path)) {
      throw new Error("projectPath must contain its .gproj");
    }
    target = gproj;
  } else if (modName !== undefined) {
    if (!modName.trim() || /[\\/:]/.test(modName) || /\.gproj$/i.test(modName)) {
      throw new Error("Use an addon name or GUID for modName");
    }
    target = modName;
  }
  const stack = buildStack(target === "vanilla" ? { ...ownRun(config), projectPath: "", addonsDir: undefined, workshopPath: undefined } : config, target);
  const layers = stack.layers.filter((layer) => target !== "vanilla" || layer.kind === "vanilla");
  for (const layer of layers) {
    if (layer.kind === "loose" && !roots.some((root) => holds(root, layer.root))) {
      throw new Error(`Addon ${layer.id} is outside the configured addon roots`);
    }
    if (layer.kind === "workshop" && ![...roots, config.workshopPath].some((root) => root && holds(root, layer.root))) {
      throw new Error(`Workshop addon ${layer.id} is outside the configured addon roots`);
    }
  }
  return readerForLayers(layers, [...stack.missing, ...stack.warnings]);
}

export function readerForLayers(layers: Layer[], unavailable: string[] = []) {
  const rank = { loose: 0, workshop: 1, vanilla: 2 };
  const ordered = [...layers].reverse().sort((a, b) => rank[a.kind] - rank[b.kind]);
  const guidHits = new Map<string, ReturnType<typeof pathOfGuid>>();
  const archives = new Map<Layer, ReturnType<typeof vfsOf>>();
  function archive(layer: Layer) {
    if (!archives.has(layer)) archives.set(layer, vfsOf(layer.root));
    return archives.get(layer);
  }
  function locate(resource: string) {
    checkAudioPath(resource);
    for (const layer of ordered) {
      if (layer.kind === "loose") {
        const real = inLayer(layer, resource);
        if (real) return { layer, real };
      } else {
        const pak = archive(layer);
        if (pak && pak.fileSize(resource) >= 0) return { layer, pak };
      }
    }
    return undefined;
  }

  function resolve(value: string) {
    const ref = audioReference(value);
    if (ref.guid && !guidHits.has(ref.guid)) guidHits.set(ref.guid, pathOfGuid([...ordered].reverse(), ref.guid));
    const hit = ref.guid ? guidHits.get(ref.guid) : undefined;
    const resource = ref.path ?? hit?.path;
    const file = resource ? locate(resource) : undefined;
    const actualGuid = ref.guid && resource && file?.layer.guidOf(resource);
    const mismatch = !!(ref.guid && (
      (hit && ref.path && hit.path.toLowerCase() !== ref.path.toLowerCase()) ||
      (actualGuid && actualGuid !== ref.guid)
    ));
    return { ...ref, path: resource, file, mismatch, knownGuid: !!(hit || (ref.guid && actualGuid === ref.guid)),
      note: mismatch ? "GUID and path disagree" : hit?.note };
  }

  function read(value: string) {
    const result = resolve(value);
    const { file, path: resource } = result;
    const bytes = file && resource && (file.pak ? file.pak.readFile(resource) : readFileSync(file.real));
    if (!bytes || !resource) throw new Error(`${value}: file not found`);
    return { path: resource, bytes, note: result.note };
  }

  return {
    unavailable,
    resolve,
    read,
    model(value: string) {
      const { path, bytes, note } = read(value);
      return { path, model: readAudioFile(bytes, path), note };
    },
    hasMeta(resource: string, layer: Layer) {
      return !!inLayer(layer, checkAudioPath(`${resource}.meta`));
    },
    list(extension: string) {
      const paths = new Map<string, string>();
      for (const layer of ordered) {
        for (const resource of layer.kind === "loose" ? layer.list("") : archive(layer)?.allFilePaths() ?? []) {
          const key = resource.toLowerCase();
          if (key.endsWith(extension) && !paths.has(key)) paths.set(key, resource);
        }
      }
      return [...paths.values()].sort();
    },
  };
}

export type AudioReader = ReturnType<typeof readerForLayers>;
