import { ENGINE_FIELD_KEYS, type EngineFields } from "./engine-conf.js";
import {
  makeReader,
  collectSources,
  resolveGroup,
  findBlockByPath,
  type ReadSources,
  type ResolvedField,
} from "./config-chain.js";

export type ResolvedEngine = Record<keyof EngineFields, ResolvedField>;

export interface ResolveOptions extends ReadSources {
  modText: string;
  relPath: string;
}

export function resolveEngineFields(args: ResolveOptions): ResolvedEngine {
  const reader = makeReader(args);
  const sources = collectSources(reader, args.modText, args.relPath);
  return resolveGroup(
    reader,
    sources,
    (s) => findBlockByPath(s.text, [...s.simPath, "Engine"]),
    ENGINE_FIELD_KEYS
  ) as ResolvedEngine;
}
