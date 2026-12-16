import type { HeldProcess } from "../../src/watchdog/probe.js";

export const heldRun = (created: number) => (): HeldProcess => ({ read: async () => ({ created, image: process.execPath }), close: () => {} });
