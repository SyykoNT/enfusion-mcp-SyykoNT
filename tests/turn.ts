const immediate = globalThis.setImmediate;
export const turn = () => new Promise<void>((done) => immediate(() => immediate(done)));
