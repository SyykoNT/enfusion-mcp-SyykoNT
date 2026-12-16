import { extname } from "node:path";
import { getProperty, parseAll, serializeAll, type EnfusionNode } from "../formats/enfusion-text.js";

const formats = {
  AudioClass: [".acp", "project"],
  AudioSignalResClass: [".sig", "signal"],
  AudioOutputStateResClass: [".afm", "mixer"],
  AudioVariablesClass: [".conf", "variables"],
  SoundClass: [".conf", "sound-parent"],
  AmplitudeClass: [".conf", "amplitude-parent"],
  FrequencyClass: [".conf", "frequency-parent"],
} as const;

export interface AudioFile {
  kind: typeof formats[keyof typeof formats][1];
  root: EnfusionNode;
  bom: boolean;
  lineEnding: "\n" | "\r\n" | "mixed";
  trailing: string;
}

export function readAudioFile(bytes: Buffer, path: string): AudioFile {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`${path}: invalid UTF-8`);
  }
  const bom = text.startsWith("\ufeff");
  if (text.startsWith("\ufeff\ufeff")) throw new Error(`${path}: multiple BOMs`);
  const trailing = text.match(/[ \t\r\n]*$/)![0];
  const crlf = text.includes("\r\n");
  const lineEnding = crlf ? (/(?<!\r)\n/.test(text) ? "mixed" : "\r\n") : "\n";
  const nodes = parseAll(text);
  const root = nodes[0];
  const format = root && Object.hasOwn(formats, root.type) ? formats[root.type as keyof typeof formats] : undefined;
  if (nodes.length !== 1 || !format || format[0] !== extname(path).toLowerCase()) {
    throw new Error(`${path}: not an audio file`);
  }
  return { kind: format[1], root, bom, lineEnding, trailing };
}

export function serializeAudioFile(file: AudioFile): Buffer {
  if (file.lineEnding === "mixed") throw new Error("Cannot serialize mixed line endings");
  return Buffer.from((file.bom ? "\ufeff" : "") + serializeAll([file.root], file.lineEnding) + file.trailing);
}

export const scalar = (node: EnfusionNode, key: string) => {
  const value = getProperty(node, key);
  return typeof value === "string" ? value : undefined;
};
export const block = (node: EnfusionNode, key: string) => {
  const value = getProperty(node, key);
  return typeof value === "object" ? value : node.children.find((child) => child.type === key);
};
export const blocks = (node: EnfusionNode) => [
  ...node.children,
  ...node.properties.flatMap(({ value }) => typeof value === "object" ? [value] : []),
];

export function audioNodes(file: AudioFile) {
  if (!["project", "mixer", "signal"].includes(file.kind)) return [];
  return blocks(file.root)
    .filter((section) => file.kind !== "signal" || ["Inputs", "Ops", "Outputs"].includes(section.type))
    .flatMap((section) => blocks(section).map((node) => ({ section: section.type, node, id: scalar(node, "id") })));
}

export const classCodes = new Map(Object.entries({
  AmplitudeClass: 19, AuxOutClass: 29, AuxSelectorClass: 34, BankLocalClass: 4, BusClass: 7,
  ConstantClass: 12, FilterChainClass: 23, FilterClass: 22, FrequencyClass: 21, GeneratorClass: 5,
  GroupClass: 3, MixerClass: 11, PlaylistClass: 24, ReplacerClass: 25, SelectorClass: 6,
  ShaderClass: 18, SignalClass: 13, SoundClass: 9, SpatialityClass: 28, StreamClass: 17,
  SwitchClass: 33, VariableClass: 30,
}));
