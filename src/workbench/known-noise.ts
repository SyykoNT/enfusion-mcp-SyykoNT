export const KNOWN_NOISE = [
  { id: "KN-1", kind: "error", match: "'SCR_Faction' is trying to set friendly factions on init but '11' is not a valid SCR_Faction!" },
  { id: "KN-2", kind: "error", match: "'SCR_Faction' is trying to set friendly factions on init but '12' is not a valid SCR_Faction!" },
  { id: "KN-3", kind: "vme", match: "Dedicated server is not correctly configured to connect to the BI backend" },
] as const;
