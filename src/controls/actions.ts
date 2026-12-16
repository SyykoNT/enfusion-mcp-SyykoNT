export const CONTROL_ACTIONS = ["invoke", "toggle", "set_text", "expand", "collapse", "select", "menu"] as const;
export type ControlAction = (typeof CONTROL_ACTIONS)[number];
