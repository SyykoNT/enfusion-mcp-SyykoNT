import { describe, it, expect, afterEach, vi } from "vitest";
import { harness } from "./reload-harness.js";

afterEach(() => vi.restoreAllMocks());

const dirty = () => {
  const h = harness();
  const port = h.client.port;
  h.client.worldProbe = {
    netstat: async () => `  TCP    0.0.0.0:${port}    0.0.0.0:0    LISTENING    4242\r\n`,
    titles: async () => ({ wins: [{ cls: "Qt683QWindowIcon", text: "World Editor - A/Worlds/W.ent*" }] }),
  };
  return h;
};

describe("wb_play reload=true runs the unsaved check of wb_reload first", () => {
  it("wb_reload refuses an unsaved world", async () => {
    const h = dirty();
    const r = await h.reload();
    expect(r.isError).toBe(true);
    expect(h.count("ReloadScripts")).toBe(0);
  });

  it("wb_play with reload refuses the same world and sends neither reload nor Play", async () => {
    const h = dirty();
    const r = await h.play(true);
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("wb_save");
    expect(h.count("ReloadScripts")).toBe(0);
    expect(h.count("play")).toBe(0);
  });
});
