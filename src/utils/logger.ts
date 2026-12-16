let held: unknown[][] | undefined;
const write = (...line: unknown[]) => {
  if (held) held.push(line);
  else console.error(...line);
};
export function holdLogs(): void {
  held = [];
}
export function releaseLogs(print: boolean): void {
  const lines = held ?? [];
  held = undefined;
  if (print) for (const line of lines) write(...line);
}

export const logger = {
  info: (msg: string, ...args: unknown[]) =>
    write(`[enfusion-mcp] ${msg}`, ...args),
  warn: (msg: string, ...args: unknown[]) =>
    write(`[enfusion-mcp] WARN: ${msg}`, ...args),
  error: (msg: string, ...args: unknown[]) =>
    write(`[enfusion-mcp] ERROR: ${msg}`, ...args),
  debug: (msg: string, ...args: unknown[]) => {
    if (process.env.ENFUSION_MCP_DEBUG)
      write(`[enfusion-mcp] DEBUG: ${msg}`, ...args);
  },
};
