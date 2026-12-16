import { untilComplete } from "../tools/pak-search-complete.js";

export const SCENARIOS = [
  { name: "installed cold", args: { query: "FindMe", scope: "installed" }, layers: 2 },
  { name: "installed stored", args: { query: "FindMe", scope: "installed" }, layers: 2 },
  { name: "loose", args: { query: "FindMe", stack: "Loose", addons: ["Loose"] }, layers: 1 },
  { name: "extra extensions", args: { query: "FindMe", stack: "Loose", addons: ["Packed", "Loose"], ext: [".st"] }, layers: 2 },
  { name: "mixed extensions", args: { query: "FindMe", stack: "Loose", addons: ["Packed", "Loose"], ext: [".c", ".st"] }, layers: 2 },
];

type Reply = { text: string; isError: boolean };
type Call = (tool: string, args: Record<string, unknown>) => Promise<Reply>;

export function semantic(text: string): string {
  const lines = text.split("\n").filter((l) => !l.startsWith("note: "));
  const header = /^(pak_search_text in .+ \(\d+ of \d+ layers, \d+\.\d MB searched); text \d+\.\d s: \d+ store, \d+ built, \d+ fresh; match \d+\.\d s\)$/;
  lines[0] = lines[0].replace(header, "$1)");
  return lines.join("\n");
}

export async function runReplies(call: Call): Promise<Record<string, Reply>> {
  const out: Record<string, Reply> = {};
  for (const s of SCENARIOS) {
    const replies = await untilComplete(() => call("pak_search_text", s.args), s.layers, { deadlineMs: 120_000, gapMs: 100 });
    const last = replies.at(-1)!;
    out[s.name] = { text: semantic(last.text), isError: !!last.isError };
  }
  return out;
}
