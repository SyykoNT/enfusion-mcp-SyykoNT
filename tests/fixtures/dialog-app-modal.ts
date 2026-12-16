import type { WinInfo } from "../../src/watchdog/signals.js";

const main: WinInfo = { hwnd: 4, cls: "Qt683QWindowIcon", text: "World Editor", visible: true, enabled: false, owner: 0, ownerEnabled: null, threadId: 75044, exStyle: 0 };
export const blockedWindows = [main, { ...main, hwnd: 6, text: "Enfusion Workbench" }];
export const indicators = [
  { ...main, hwnd: 8, cls: "UAC_InputIndicatorOverlayWnd", text: "", threadId: 538864, exStyle: 0x08200008, enabled: true },
  { ...main, hwnd: 9, cls: "UAC Input Indicator", text: "", threadId: 538864, exStyle: 0x08080028, enabled: true },
];
export const appModal = { ...main, hwnd: 5, text: "Script Authorization Required", enabled: true };
