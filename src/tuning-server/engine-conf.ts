export interface EngineFields {
  MaxPower: number;
  MaxTorque: number;
  RpmMaxPower: number;
  RpmMaxTorque: number;
  Steepness: number;
  RpmIdle: number;
  RpmRedline: number;
  RpmMax: number;
  Inertia: number;
  InertiaCoupled: number;
  Friction: number;
}

export const ENGINE_FIELD_KEYS: (keyof EngineFields)[] = [
  "MaxPower",
  "MaxTorque",
  "RpmMaxPower",
  "RpmMaxTorque",
  "Steepness",
  "RpmIdle",
  "RpmRedline",
  "RpmMax",
  "Inertia",
  "InertiaCoupled",
  "Friction",
];
