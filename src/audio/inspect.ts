import type { EnfusionNode } from "../formats/enfusion-text.js";
import { audioNodes, block, blocks, classCodes, scalar, type AudioFile } from "./model.js";
import { audioReference, type AudioReader } from "./reader.js";

const description = ({ section, node, id }: ReturnType<typeof audioNodes>[number]) => ({
  section, type: node.type, id, headId: node.id, name: scalar(node, "name"), parent: parentOf(node),
});
const members = (node: EnfusionNode, key: string) => {
  const group = block(node, key);
  return group ? blocks(group) : [];
};
const values = (node: EnfusionNode, key: string) => block(node, key)?.values ?? [];
const parentOf = (node: EnfusionNode) => node.inheritance ?? scalar(node, "parent");
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

type Edge = { kind: string; from?: string; out?: string; to?: string; in?: string };
export function audioEdges(file: AudioFile): Edge[] {
  const edges: Edge[] = [];
  const links = (kind: string, to: string | undefined, input: string | undefined, items: EnfusionNode[]) => {
    for (const link of items.filter((item) => item.type === "ConnectionClass")) {
      edges.push({ kind, from: scalar(link, "id"), out: scalar(link, "port"), to, in: input });
    }
  };
  for (const { node, id } of audioNodes(file)) {
    for (const connection of members(node, "ins")) {
      links("input", id, connection.id?.startsWith("con:") ? connection.id.slice(4) : scalar(connection, "id"), members(connection, "links"));
    }
    for (const connection of members(node, "conns")) {
      for (const inner of members(connection, "conn")) {
        links("signal-input", id, scalar(connection, "port"), members(inner, "links"));
      }
    }
    if (file.kind === "signal") {
      links("operation-input", id, undefined, members(node, "inputs"));
      const input = scalar(node, "input");
      if (input !== undefined) edges.push({ kind: "output-input", from: input, to: id });
      for (const child of values(node, "children")) edges.push({ kind: "signal-child", from: id, to: child });
    }
  }
  return edges;
}

const resourceKeys = /^(res|path|parent|filename|listenerWindowModel|varResource|varLocalResource)$/i;
const resourcePath = /\.(acp|sig|siga|afm|conf|wav|snd|et|emat|edds|ogg|xob|ast|agr|bin|ptc|layout|imageset)$/i;
const guidPrefix = /^\{[0-9a-f]{16}\}/i;
function* resourceRefs(node: EnfusionNode, key = node.type, owner?: string): Generator<{ key: string; value: string; node?: string }> {
  owner = scalar(node, "id") ?? owner;
  if (node.inheritance) yield { key: "inheritance", value: node.inheritance, node: owner };
  for (const prop of node.properties) {
    if (typeof prop.value !== "string") yield* resourceRefs(prop.value, prop.key, owner);
    else if (guidPrefix.test(prop.value) || (resourceKeys.test(prop.key) && (prop.key !== "parent" || !/^-?\d+$/.test(prop.value))) || resourcePath.test(prop.value)) {
      yield { key: prop.key, value: prop.value, node: owner };
    }
  }
  for (const value of node.values) {
    if (guidPrefix.test(value) || resourceKeys.test(key) || resourcePath.test(value)) yield { key, value, node: owner };
  }
  for (const child of node.children) yield* resourceRefs(child, child.type, owner);
}

const declaredVariables = (file: AudioFile) => members(file.root, "Variables").filter((node) => node.type === "AudioVariableClass");
const nodeFields = (node: EnfusionNode): unknown => ({
  type: node.type, className: node.className, headId: node.id, parent: node.inheritance, append: node.append,
  properties: node.properties.map(({ key, value }) => ({ key, value: typeof value === "string" ? value : nodeFields(value) })),
  values: node.values, children: node.children.map(nodeFields),
});

export function inspectAudio(file: AudioFile, reader: AudioReader) {
  const nodes = audioNodes(file);
  const incomplete = new Set(reader.unavailable);
  const deps = new Map<string, ReturnType<AudioReader["model"]> | undefined>();
  const refs = new Map<string, ReturnType<typeof reference>>();

  function dependency(value: string | undefined, kind: AudioFile["kind"], label: string) {
    if (!value) {
      incomplete.add(`${label}: missing ${kind} reference`);
      return undefined;
    }
    const key = `${kind}\0${value}`;
    if (!deps.has(key)) {
      try {
        const result = reader.model(value);
        if (result.note === "GUID and path disagree") throw new Error(result.note);
        if (result.model.kind !== kind) throw new Error(`expected ${kind}, got ${result.model.kind}`);
        deps.set(key, result);
      } catch (e) {
        incomplete.add(`${value}: ${errorText(e)}`);
        deps.set(key, undefined);
      }
    }
    return deps.get(key);
  }

  function reference(value: string) {
    try {
      const ref = audioReference(value);
      const result = reader.resolve(value);
      return {
        form: ref.form, path: result.path, exists: !!result.file, layer: result.file?.layer.kind,
        mismatch: result.mismatch, note: result.note, error: undefined as string | undefined,
        unknownGuid: !!(ref.guid && !result.knownGuid),
      };
    } catch (e) {
      return { exists: false, error: errorText(e), form: undefined, path: undefined, mismatch: false, unknownGuid: false };
    }
  }
  const resolve = (value: string) => {
    if (!refs.has(value)) refs.set(value, reference(value));
    return refs.get(value)!;
  };
  const references = () => [...resourceRefs(file.root)].map((row) => ({ ...row, ...resolve(row.value) }));

  function inheritedName(value: string, seen = new Set<string>()): string | undefined {
    if (seen.has(value)) {
      incomplete.add(`${value}: cyclic sound parent`);
      return undefined;
    }
    seen.add(value);
    const parent = dependency(value, "sound-parent", value)?.model.root;
    if (!parent) return undefined;
    const next = parentOf(parent);
    return scalar(parent, "name") ?? (next ? inheritedName(next, seen) : undefined);
  }

  function events() {
    const groups = new Map<string, { name: string; nodes: { id?: string; origin: string; parent?: string }[] }>();
    for (const { node, id } of nodes.filter(({ node }) => node.type === "SoundClass")) {
      const inline = scalar(node, "name");
      const parent = parentOf(node);
      const name = inline ?? (parent ? inheritedName(parent) : undefined);
      if (name === undefined) incomplete.add(`SoundClass ${id ?? "without id"}: event name unknown`);
      const key = name === undefined ? `\0${groups.size}` : name;
      let group = groups.get(key);
      if (!group) groups.set(key, group = { name: name ?? "unknown", nodes: [] });
      group.nodes.push({ id, origin: inline !== undefined ? "inline" : name !== undefined ? "inherited" : "unknown", parent });
    }
    return [...groups.values()];
  }

  function amplitudeRange(node: EnfusionNode) {
    const inline = scalar(node, "outerRange");
    if (inline !== undefined) return { outerRange: inline, origin: "inline" };
    let parent = parentOf(node);
    const seen = new Set<string>();
    while (parent) {
      const dep = dependency(parent, "amplitude-parent", parent);
      if (!dep) break;
      const key = dep.path.toLowerCase();
      if (seen.has(key)) break;
      seen.add(key);
      const range = scalar(dep.model.root, "outerRange");
      if (range !== undefined) return { outerRange: range, origin: dep.path };
      parent = parentOf(dep.model.root);
    }
    incomplete.add(`Amplitude ${scalar(node, "id") ?? "without id"}: outerRange unknown`);
    return { outerRange: "unknown", origin: "unknown" };
  }

  function fileFact(value: string | undefined, label: string) {
    const ref = value ? resolve(value) : undefined;
    if (!ref?.exists || ref.mismatch || ref.unknownGuid) {
      incomplete.add(`${label}: ${value ?? "missing resource"} (${ref?.error ?? ref?.note ?? "unresolved"})`);
    }
    return { reference: value, path: ref?.path };
  }

  function fullEvents() {
    const index = new Map<string, typeof nodes>();
    for (const entry of nodes) {
      if (!entry.id) continue;
      const entries = index.get(entry.id);
      if (entries) entries.push(entry);
      else index.set(entry.id, [entry]);
    }
    const incoming = new Map<string, Edge[]>();
    for (const edge of audioEdges(file)) {
      if (!edge.to) continue;
      const edges = incoming.get(edge.to);
      if (edges) edges.push(edge);
      else incoming.set(edge.to, [edge]);
    }
    return events().map((event) => {
      const pending = [...new Set(event.nodes.map(({ id }) => id))];
      const seen = new Set(pending);
      const banks = [], amplitudes = [], signals = [], selectors = [];
      for (const id of pending) {
        const entries = id ? index.get(id) : undefined;
        if (!id || entries?.length !== 1) {
          incomplete.add(`${event.name}: ${id ?? "missing id"} has ${entries?.length ?? 0} matching nodes`);
          continue;
        }
        const { node } = entries[0];
        const base = { id, name: scalar(node, "name") ?? null };
        if (node.type === "BankLocalClass") {
          const samples = members(node, "Samples");
          banks.push({ ...base, volumeDb: scalar(node, "Volume") ?? null, sampleCount: samples.length,
            firstSamples: samples.slice(0, 3).map((sample) => scalar(sample, "Filename") ?? null) });
        } else if (node.type === "AmplitudeClass") {
          amplitudes.push({ ...base, ...amplitudeRange(node) });
        } else if (node.type === "SignalClass") {
          signals.push({ ...base, ...fileFact(scalar(node, "res"), `Signal ${id}`) });
        } else if (node.type === "SelectorClass" || node.type === "AuxSelectorClass") {
          const parent = parentOf(node);
          selectors.push({ ...base, ...(parent ? fileFact(parent, `Selector ${id}`) : {}) });
        }
        for (const { from } of incoming.get(id) ?? []) {
          if (seen.has(from)) continue;
          seen.add(from);
          pending.push(from);
        }
      }
      return { ...event, banks, amplitudes, signals, selectors };
    });
  }

  function samples() {
    return nodes.filter(({ node }) => node.type === "BankLocalClass").map((entry) => ({
      ...description(entry),
      samples: members(entry.node, "Samples").map((node, position) => {
        const filename = scalar(node, "Filename");
        const ref = filename === undefined ? undefined : resolve(filename);
        let meta: boolean | undefined;
        if (ref?.exists && ref.layer === "loose" && ref.path) {
          try {
            const { file: provider } = reader.resolve(filename!);
            meta = reader.hasMeta(ref.path, provider!.layer);
          } catch (e) {
            incomplete.add(`${ref.path}.meta: ${errorText(e)}`);
          }
        }
        return { position, index: scalar(node, "Index"), filename, ...ref, path: ref?.path, meta };
      }),
    }));
  }

  function variableUses() {
    return nodes.flatMap(({ node, id }) => {
      const name = scalar(node, "varName");
      const resource = scalar(node, "varResource");
      if (node.type !== "VariableClass" && name === undefined && resource === undefined) return [];
      const vars = dependency(resource, "variables", `node ${id}`)?.model;
      return [{ id, name, resource, declared: vars ? declaredVariables(vars).some((n) => n.id === name) : "unknown" as const }];
    });
  }

  function validate() {
    const findings: { rule: string; severity: string; node?: string; link?: string }[] = [];
    const add = (rule: string, severity: string, node?: string, link?: string) => findings.push({ rule, severity, node, link });
    const edges = audioEdges(file);
    const byId = new Map<string, EnfusionNode>();
    for (const { node, id } of nodes) {
      if (!id) continue;
      if (byId.has(id)) add("V2", "error", id);
      byId.set(id, node);
      if (node.id !== undefined && node.type !== "ACPInOut" && node.id !== id) add("V3", "warning", id, node.id);
      const code = classCodes.get(node.type);
      if (file.kind === "project" && code !== undefined && (Number(id) % 1024 !== code)) add("V4", "info", id, node.type);
    }
    for (const { from, out, to, in: input } of edges) {
      if (!from || !byId.has(from) || !to || !byId.has(to)) add("V1", "error", to, `${from ?? "?"}:${out ?? "?"}->${to ?? "?"}:${input ?? "?"}`);
    }
    for (const { node, id } of nodes) {
      const routes = edges.filter((edge) => edge.from === id && byId.get(edge.to ?? "")?.type === "MixerClass");
      const mixer = scalar(node, "outState"), port = scalar(node, "outStatePort");
      const aux = scalar(node, "OSPort");
      if ((mixer && !routes.some((edge) => edge.to === mixer && edge.in === port)) ||
          (aux && !routes.some((edge) => edge.in === aux)) ||
          (node.type === "SoundClass" && routes.some((edge) => edge.to !== mixer || edge.in !== port)) ||
          (node.type === "AuxOutClass" && routes.some((edge) => edge.in !== aux))) {
        add("V5", "error", id, [mixer, port, aux, ...routes.map((edge) => `${edge.to}:${edge.in}`)].filter(Boolean).join(" "));
      }
      if (node.type === "SignalClass") {
        const signal = dependency(scalar(node, "res"), "signal", `node ${id}`)?.model;
        if (signal) {
          const parts = audioNodes(signal);
          for (const [section, ports] of [
            ["Inputs", edges.filter((e) => e.to === id && e.kind === "signal-input").map((e) => e.in)],
            ["Outputs", id === undefined ? [] : edges.filter((e) => e.from === id).map((e) => e.out)],
          ] as const) {
            for (const portId of new Set(ports)) {
              if (!portId || !parts.some((p) => p.section === section && p.id === portId)) add("V7", "error", id, `${section}:${portId ?? "?"}`);
            }
          }
        }
      }
      const parent = parentOf(node);
      if (parent && (node.type === "AmplitudeClass" || node.type === "FrequencyClass" || node.type === "SoundClass")) {
        const kind = node.type === "AmplitudeClass" ? "amplitude-parent" : node.type === "FrequencyClass" ? "frequency-parent" : "sound-parent";
        dependency(parent, kind, `node ${id}`);
      }
      if (node.type === "GroupClass") {
        for (const child of values(node, "children")) if (!byId.has(child)) add("V8", "warning", id, child);
      }
      const piid = scalar(node, "piid");
      if (piid !== undefined && !byId.has(piid)) add("V10", "info", id, piid);
    }
    for (const row of references()) {
      if (!row.exists || row.mismatch || row.unknownGuid) add("V6", "error", row.node, row.value);
      if (row.error) incomplete.add(`${row.value}: ${row.error}`);
    }
    if (file.kind === "project") {
      events();
      for (const { id, resource, name, declared } of variableUses()) {
        if (declared === false) add("V9", "error", id, `${resource}:${name ?? "?"}`);
      }
      for (const bank of samples()) {
        for (const sample of bank.samples) if (sample.meta === false) add("V11", "error", bank.id, sample.path);
      }
    }
    return { verdict: incomplete.size ? "incomplete" : findings.some((r) => r.severity === "error") ? "errors" : "clean", findings };
  }

  return {
    incomplete,
    events,
    fullEvents,
    nodes: () => nodes.map(description),
    node(id: string) {
      const selected = nodes.filter((entry) => entry.id === id);
      if (selected.length !== 1) throw new Error(selected.length ? `Duplicate node id ${id}` : `No node with id ${id}`);
      return { ...description(selected[0]), fields: nodeFields(selected[0].node), links: audioEdges(file).filter((edge) => edge.from === id || edge.to === id) };
    },
    graph: () => ({ nodes: nodes.map(description), edges: audioEdges(file) }),
    samples,
    variables: () => file.kind === "variables"
      ? declaredVariables(file).map((node) => ({ name: node.id, fields: nodeFields(node) }))
      : variableUses(),
    mixer: () => nodes.filter(({ node }) => file.kind === "mixer" || node.type === "MixerClass" || node.type === "AuxOutClass")
      .map((entry) => ({ ...description(entry), res: scalar(entry.node, "res"), fields: nodeFields(entry.node) })),
    signal: () => ({
      compiled: file.kind === "signal" ? !!block(file.root, "compiled") : undefined,
      nodes: nodes.filter(({ node }) => file.kind === "signal" || node.type === "SignalClass")
        .map((entry) => ({ ...description(entry), res: scalar(entry.node, "res"), fields: nodeFields(entry.node) })),
    }),
    references,
    validate,
    summary() {
      const refs = references();
      return {
        kind: file.kind, lineEnding: file.lineEnding === "mixed" ? "mixed" : file.lineEnding === "\r\n" ? "CRLF" : "LF",
        sections: Object.fromEntries(blocks(file.root).map((section) => [section.type, blocks(section).length])),
        events: file.kind === "project" ? events() : [],
        unresolved: refs.filter((row) => !row.exists || row.mismatch || row.unknownGuid).length,
      };
    },
  };
}

function diff<K, V>(before: Map<K, V>, after: Map<K, V>) {
  const added = [...after].filter(([key]) => !before.has(key)).map(([, value]) => value);
  const removed = [...before].filter(([key]) => !after.has(key)).map(([, value]) => value);
  const changed = [...before].flatMap(([key, old]) => {
    const next = after.get(key);
    return next !== undefined && JSON.stringify(old) !== JSON.stringify(next) ? [{ key, before: old, after: next }] : [];
  });
  return { added, removed, changed };
}

export function compareAudio(before: AudioFile, after: AudioFile, reader: AudioReader) {
  const left = inspectAudio(before, reader), right = inspectAudio(after, reader);
  const events = (file: AudioFile, inspect: typeof left) => {
    const sounds = new Map(audioNodes(file).filter(({ node }) => node.type === "SoundClass").map(({ node, id }) => [id, node]));
    return new Map(inspect.fullEvents().filter((event) => event.nodes.some((node) => node.origin !== "unknown")).map((event) => [event.name, {
      ...event, definitions: event.nodes.map(({ id }) => sounds.has(id) ? nodeFields(sounds.get(id)!) : undefined),
    }]));
  };
  const banks = (file: AudioFile, inspect: typeof left) => {
    const result = new Map<string, { id: string; name?: string; volumeDb?: string; fields: unknown }>();
    const samples = new Map<string, { bankId: string; position: number; index?: string; filename?: string; fields: unknown }>();
    for (const { node, id } of audioNodes(file)) {
      if (node.type !== "BankLocalClass") continue;
      if (!id || result.has(id)) {
        inspect.incomplete.add(`Bank ${id ?? "without id"} cannot be matched unambiguously`);
        continue;
      }
      const children = node.children.filter((child) => child.type !== "Samples");
      const properties = node.properties.filter(({ key }) => key !== "Samples");
      result.set(id, { id, name: scalar(node, "name"), volumeDb: scalar(node, "Volume"), fields: nodeFields({ ...node, children, properties }) });
      for (const [position, sample] of members(node, "Samples").entries()) {
        samples.set(`${id}:${position}`, { bankId: id, position, index: scalar(sample, "Index"),
          filename: scalar(sample, "Filename"), fields: nodeFields(sample) });
      }
    }
    return { banks: result, samples };
  };
  const eventChanges = diff(events(before, left), events(after, right));
  const a = banks(before, left), b = banks(after, right);
  const incomplete = [...new Set([...left.incomplete, ...right.incomplete])];
  return { verdict: incomplete.length ? "incomplete" : "complete", incomplete,
    events: eventChanges, banks: diff(a.banks, b.banks), samples: diff(a.samples, b.samples) };
}
