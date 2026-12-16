import { expect } from "vitest";

export const LINE_BREAKS = [0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x2028, 0x2029].map((c) => String.fromCharCode(c));

export function expectNoLineBreak(text: string): void {
  for (const ch of LINE_BREAKS) expect(text.includes(ch), `U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")} in reply`).toBe(false);
}
