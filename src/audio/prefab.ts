import { parse, type EnfusionNode } from "../formats/enfusion-text.js";
import { inspectAudio } from "./inspect.js";
import { block, blocks } from "./model.js";
import type { AudioReader } from "./reader.js";

export function inspectAudioPrefab(reader: AudioReader, start: string) {
  const incomplete = new Set(reader.unavailable);
  const levels: { path: string; root: EnfusionNode }[] = [];
  const seen = new Set<string>();
  const failedChain = () => ({
    verdict: "incomplete", ancestry: levels.map(({ path }) => path).reverse(), components: [], incomplete: [...incomplete],
  });
  for (let next: string | undefined = start; next !== undefined;) {
    try {
      const { path, bytes, note } = reader.read(next);
      if (!/\.et$/i.test(path)) throw new Error("expected an .et prefab");
      if (note === "GUID and path disagree") throw new Error(note);
      const key = path.toLowerCase();
      if (seen.has(key)) throw new Error("cyclic prefab ancestry");
      const root = parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      seen.add(key);
      levels.push({ path, root });
      next = root.inheritance;
    } catch (e) {
      incomplete.add(`${next}: ${(e as Error).message}`);
      return failedChain();
    }
  }
  if (incomplete.size) return failedChain();
  levels.reverse();

  type Filename = { reference: string; source: string; append: boolean };
  const components = new Map<string, { id?: string; type: string; filenames: Filename[] }>();
  for (const { path, root } of levels) {
    const container = block(root, "components");
    if (!container) continue;
    for (const [i, node] of blocks(container).entries()) {
      const type = node.className ?? node.type;
      if (!/Sounds?Component$/.test(type)) continue;
      const key = node.id?.toUpperCase() ?? `${path}:${i}`;
      const list = block(node, "Filenames");
      if (node.inheritance && (!list || list.append)) incomplete.add(`${node.inheritance}: component template not read`);
      const inherited = components.get(key)?.filenames ?? [];
      const entries = list?.values.map((reference) => ({ reference, source: path, append: !!list.append })) ?? [];
      components.set(key, { id: node.id, type, filenames: list && !list.append ? entries : [...inherited, ...entries] });
    }
  }

  const cache = new Map<string, ReturnType<typeof readEvents>>();
  function readEvents(reference: string) {
    try {
      const { model, path, note } = reader.model(reference);
      if (note === "GUID and path disagree") throw new Error(note);
      if (model.kind !== "project") throw new Error("expected an .acp project");
      const inspect = inspectAudio(model, reader);
      const events = inspect.events().filter((row) => row.nodes.some((node) => node.origin !== "unknown")).map(({ name }) => name);
      return { path, events, incomplete: [...inspect.incomplete] };
    } catch (e) {
      return { events: [], incomplete: [(e as Error).message] };
    }
  }
  const result = [...components.values()].map((component) => {
    const matches = new Map<string, number[]>();
    const filenames = component.filenames.map((entry, index) => {
      if (!cache.has(entry.reference)) cache.set(entry.reference, readEvents(entry.reference));
      const file = cache.get(entry.reference)!;
      for (const issue of file.incomplete) incomplete.add(`${entry.reference}: ${issue}`);
      for (const event of file.events) {
        const hits = matches.get(event);
        if (hits) hits.push(index);
        else matches.set(event, [index]);
      }
      return { ...entry, ...file };
    });
    const events = [...matches].map(([name, [first, ...later]]) => {
      const blockers = filenames.slice(0, first).filter((file) => file.incomplete.length).map((file) => file.reference);
      if (blockers.length) return { name, verdict: "incomplete", blockers };
      const entry = (index: number) => ({ index, path: filenames[index].path });
      return { name, verdict: "resolved", winner: entry(first), shadowed: later.map(entry) };
    });
    return { ...component, filenames, events };
  });
  return {
    verdict: incomplete.size ? "incomplete" : "complete", ancestry: levels.map(({ path }) => path),
    components: result, incomplete: [...incomplete], message: result.length ? undefined : "No sound component in the prefab ancestry",
  };
}
