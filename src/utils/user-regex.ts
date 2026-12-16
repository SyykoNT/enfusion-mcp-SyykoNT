export function inlineFlags(source: string, flags: string): { source: string; flags: string } {
  if (!source.startsWith("(?i)")) return { source, flags };
  return { source: source.slice(4), flags: flags.includes("i") ? flags : `${flags}i` };
}

export const userRegex = (source: string, flags = "") => {
  const r = inlineFlags(source, flags);
  return new RegExp(r.source, r.flags);
};
