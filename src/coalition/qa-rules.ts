type Level = "FAIL" | "WARN" | "INFO";
const check = <T extends Level>(level: T, title: string, why: string) => ({ level, title, why });

export const QA_RULES = {
  Q1: { ...check("FAIL", "Global log calls", "Mission diagnostics write to the game log."), summary: "INFO", names: ["Print", "PrintFormat"] },
  Q2a: { ...check("FAIL", "Per-frame events", "These callbacks run on a frame budget. ProcessFrame is not an engine callback in the API index."), names: ["EOnFrame", "EOnPostFrame", "EOnFixedFrame", "EOnPostFixedFrame"], masks: ["FRAME", "POSTFRAME", "FIXEDFRAME", "POSTFIXEDFRAME"] },
  Q2b: { ...check("FAIL", "Fast repeating timer", "A short repeating delay keeps work on the queue."), threshold: 1000 },
  Q2c: { ...check("FAIL", "Work in action checks", "Action checks run often; use cached values."), names: ["CanBeShownScript", "CanBePerformedScript", "GetActionNameScript"] },
  Q3a: { ...check("FAIL", "Launch switch", "A mission should not rely on launch arguments."), names: ["IsCLIParam", "GetCLIParam"] },
  Q3b: { ...check("FAIL", "Self-check or probe", "Remove test code before submission."), names: /SelfCheck|Probe/ },
  Q3c: check("WARN", "Logging timer", "A diagnostics-only timer is unnecessary in play."),
  Q4: { ...check("FAIL", "Framework override", "Explain why this class must be modified."), unknown: "WARN", explained: "INFO", reason: /^\s*\/\/ Why modded:\s*(\S+(?:\s+\S+){2,})\s*$/ },
  Q5: { ...check("FAIL", "Placed assets exceed declared count", "The briefing and PR should match the mission."), mismatch: "WARN", summary: "INFO" },
  Q6: check("FAIL", "Resource reference", "A resource name and its GUID must resolve together."),
  Q7: { ...check("FAIL", "Per-deleter logging", "Load work multiplies by the number of placements. Vanilla EOnFrame calls PerformDeletion on the first runtime frame, then clears the frame event mask (scripts/Game/Campaign/SCR_PrefabDeleterEntity.c:56-57)."), load: "WARN", summary: "INFO", entries: ["EOnInit", "OnPostInit", "EOnActivate"], query: /^(?:QueryEntitiesBy|FindEntity)/,
    vanilla: { entry: "PerformDeletion" } },
  Q8: check("INFO", "Model and prefab evidence", "Review saved overrides separately from model data."),
  Q9: { ...check("INFO", "Mission settings", "Compare settings with the recent release corpus."), outlier: "WARN", corpusSize: 10, fields: [
    "Lock unused slots (plugin 2's Disable JIP)", "Safe start time limit on", "Safe start time limit", "Time limit (minutes)",
    "Respawn", "Respawn mode", "Wave respawn", "Time to respawn",
  ] },
} as const;

export type Rule = keyof typeof QA_RULES;

export type PureCall = { owner: string; name: string; writes: readonly (number | "receiver")[]; signatures: readonly string[]; evidence: string };
export const QA_PURE_CALLS: readonly PureCall[] = [
  { owner: "Class", name: "Cast", writes: [], signatures: ["static proto Class Cast (Class from)"], evidence: "Safely down-casts a pointer or returns null." },
  { owner: "ArmaReforgerScripted", name: "GetCallqueue", writes: [], signatures: ["ScriptCallQueue GetCallqueue ()"], evidence: "Returns the script call queue." },
  { owner: "System", name: "GetTickCount", writes: [], signatures: ["static proto int GetTickCount (int prev=0)"], evidence: "Returns elapsed milliseconds." },
  { owner: "string", name: "IsEmpty", writes: [], signatures: ["proto external bool IsEmpty ()"], evidence: "Tests whether the string is empty." },
  { owner: "string", name: "Format", writes: [], signatures: ["static proto string Format (string fmt, void param1=NULL, void param2=NULL, void param3=NULL, void param4=NULL, void param5=NULL, void param6=NULL, void param7=NULL, void param8=NULL, void param9=NULL)"], evidence: "Builds and returns a formatted string." },
  { owner: "array", name: "Count", writes: [], signatures: ["proto native int Count ()"], evidence: "Returns the element count." },
  { owner: "array", name: "Contains", writes: [], signatures: ["proto bool Contains (T value)"], evidence: "Tests whether the array contains the value." },
  { owner: "array", name: "Insert", writes: ["receiver"], signatures: ["proto int Insert (T value)"], evidence: "Inserts an element at the end of the array." },
  { owner: "map", name: "Set", writes: ["receiver"], signatures: ["proto void Set (TKey key, TValue value)"], evidence: "Sets the element at the given key." },
  { owner: "map", name: "Insert", writes: ["receiver"], signatures: ["proto bool Insert (TKey key, TValue value)"], evidence: "Inserts a new element into the map." },
  { owner: "InventoryStorageManagerComponent", name: "FindItemWithComponents", writes: [], signatures: ["proto external IEntity FindItemWithComponents (array< TypeName > componentsQuery, EStoragePurpose purpose=EStoragePurpose.PURPOSE_DEPOSIT)"], evidence: "Finds the first item with all requested component types." },
  { owner: "InventoryStorageManagerComponent", name: "GetStorages", writes: [0], signatures: ["proto external int GetStorages (out notnull array< BaseInventoryStorageComponent > outStorages, EStoragePurpose purpose=EStoragePurpose.PURPOSE_ANY)"], evidence: "Fills the out argument with managed storages." },
  { owner: "BaseInventoryStorageComponent", name: "GetAll", writes: [0], signatures: ["proto external int GetAll (out notnull array< IEntity > outItems, bool includeChildComponents=true)"], evidence: "The API signature marks outItems as out." },
  { owner: "BaseInventoryStorageComponent", name: "GetOwnedStorages", writes: [0], signatures: ["proto external bool GetOwnedStorages (out notnull array< BaseInventoryStorageComponent > outStorages, int depth, bool includeHierarchy)"], evidence: "Fills the out argument with attached storages." },
  { owner: "IEntity", name: "FindComponent", writes: [], signatures: ["proto external Managed FindComponent (TypeName typeName)"], evidence: "Finds the first component of the requested type." },
  { owner: "map", name: "IsEmpty", writes: [], signatures: ["proto native bool IsEmpty ()"], evidence: "EnfusionScriptAPI interfacemap.html: Returns true if the map size is 0, false otherwise." },
  { owner: "map", name: "GetElement", writes: [], signatures: ["proto TValue GetElement (int index)"], evidence: "EnfusionScriptAPI interfacemap.html: Return the i-th element in the map." },
  { owner: "array", name: "IsEmpty", writes: [], signatures: ["proto native bool IsEmpty ()"], evidence: "EnfusionScriptAPI interfacearray-1-g.html: Returns true if the array size is 0, false otherwise." },
  { owner: "array", name: "RemoveOrdered", writes: ["receiver"], signatures: ["proto native void RemoveOrdered (int index)"], evidence: "EnfusionScriptAPI interfacearray-1-g.html: Removes element from array, but retains all elements ordered." },
];

export const QA_GET_GAME_BODY = "return g_ARGame;";
