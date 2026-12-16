export type ScriptType =
  | "modded"
  | "component"
  | "gamemode"
  | "action"
  | "entity"
  | "manager"
  | "basic";

export interface ScriptOptions {
  className: string;
  scriptType: ScriptType;
  parentClass?: string;
  methods?: string[];
  newMethods?: string[];
  dynamicMethods?: string[];
  description?: string;
  attributes?: ScriptAttribute[];
  replicated?: boolean;
}

export interface ScriptAttribute {
  type: string;
  name: string;
  default?: string;
  desc?: string;
}

const DEFAULT_PARENTS: Record<ScriptType, string> = {
  modded: "",
  component: "ScriptComponent",
  gamemode: "SCR_BaseGameMode",
  action: "ScriptedUserAction",
  entity: "GenericEntity",
  manager: "",
  basic: "",
};

const COMPONENT_METHODS = [
  {
    signature: "override void EOnInit(IEntity owner)",
    body: "    // Called when the component is initialized",
  },
  {
    signature: "override void OnPostInit(IEntity owner)",
    body: "    // Called after all components are initialized",
  },
  {
    signature: "override void OnDelete(IEntity owner)",
    body: "    // Called when the entity is deleted",
  },
];

const GAMEMODE_METHODS = [
  {
    signature: "override void OnGameStart()",
    body: "    super.OnGameStart();\n    // Called when the game mode starts",
  },
  {
    signature: "override void OnPlayerConnected(int playerId)",
    body: "    super.OnPlayerConnected(playerId);\n    // Called when a player connects",
  },
  {
    signature: "override void OnPlayerDisconnected(int playerId, KickCauseCode cause, int timeout)",
    body: "    super.OnPlayerDisconnected(playerId, cause, timeout);\n    // Called when a player disconnects",
  },
  {
    signature: "override void OnPlayerSpawned(int playerId, IEntity controlledEntity)",
    body: "    super.OnPlayerSpawned(playerId, controlledEntity);\n    // Called when a player spawns",
  },
];

const ACTION_METHODS = [
  {
    signature: "override void PerformAction(IEntity pOwnerEntity, IEntity pUserEntity)",
    body: "    // Called when the action is performed by the user",
  },
  {
    signature: "override bool CanBePerformedScript(IEntity user)",
    body: "    // Return true if the action can be performed\n    return true;",
  },
  {
    signature: "override bool CanBeShownScript(IEntity user)",
    body: "    // Return true if the action should be visible\n    return true;",
  },
  {
    signature: "override bool HasLocalEffectOnlyScript()",
    body: "    // Return true if the action only has local effects (no replication)\n    return false;",
  },
];

const ENTITY_METHODS = [
  {
    signature: "override void EOnInit(IEntity owner)",
    body: "    // Called when the entity is initialized\n    SetEventMask(EntityEvent.FRAME);",
  },
  {
    signature: "override void EOnFrame(IEntity owner, float timeSlice)",
    body: "    // Called every frame (requires EntityEvent.FRAME flag)",
  },
];

export function generateScript(opts: ScriptOptions): string {
  const parent = opts.parentClass || DEFAULT_PARENTS[opts.scriptType];
  const lines: string[] = [];

  if (opts.description) {
    for (const line of opts.description.split(/\r\n|\r|\n/)) lines.push(`// ${line}`);
    lines.push("");
  }

  const effectiveMethods = opts.methods ?? opts.dynamicMethods;

  switch (opts.scriptType) {
    case "modded":
      lines.push(...generateModded(opts.className, parent, effectiveMethods));
      break;
    case "component":
      lines.push(...generateComponent(opts.className, parent, effectiveMethods, opts));
      break;
    case "gamemode":
      lines.push(...generateGamemode(opts.className, parent, effectiveMethods));
      break;
    case "action":
      lines.push(...generateAction(opts.className, parent, effectiveMethods));
      break;
    case "entity":
      lines.push(...generateEntity(opts.className, parent, effectiveMethods, opts));
      break;
    case "manager":
      lines.push(...generateManager(opts.className, effectiveMethods));
      break;
    case "basic":
      lines.push(...generateBasic(opts.className, parent, effectiveMethods));
      break;
  }

  lines.push("");
  return lines.join("\n");
}

function generateModded(className: string, parent: string, methods?: string[]): string[] {
  if (!parent) {
    throw new Error("Modded scripts require a parentClass to mod");
  }

  const lines: string[] = [];
  lines.push(`modded class ${parent}`);
  lines.push("{");

  if (methods && methods.length > 0) {
    for (const method of methods) {
      const clean = stripOverride(method);
      const name = extractMethodName(clean);
      const params = extractParamNames(clean);
      lines.push(`  override ${clean}`);
      lines.push("  {");
      lines.push(`    ${superCall(clean, name, params)}`);
      lines.push("  }");
      lines.push("");
    }
  } else {
    lines.push("  // Add your overrides here");
    lines.push("");
  }

  lines.push("}");
  return lines;
}

function placeholderReturn(signature: string): string {
  const type = signature.trim().replace(/^((static|protected|private|sealed)\s+)+/, "").split(/\s+/)[0];
  const value = ({ void: "", int: "0", float: "0", bool: "false", string: '""', vector: "vector.Zero" } as Record<string, string>)[type] ?? "null";
  return value ? `\n    return ${value};` : "";
}

function generateComponent(className: string, parent: string, methods?: string[], opts?: ScriptOptions): string[] {
  const lines: string[] = [];
  lines.push("[ComponentEditorProps(category: \"GameScripted\", description: \"\")]");
  lines.push(`class ${className}Class : ${parent}Class`);
  lines.push("{");
  lines.push("}");
  lines.push("");
  lines.push(`class ${className} : ${parent}`);
  lines.push("{");
  lines.push("  // Member variables");
  lines.push("");
  lines.push(...attributeLines(opts?.attributes));
  if (opts?.replicated) lines.push(...REPLICATED_LINES);

  const methodList = withEventMask(methods?.length
    ? methods.map((m) => {
        const clean = stripOverride(m);
        return { signature: `override ${clean}`, body: `    // TODO: implement ${extractMethodName(clean)}` };
      })
    : COMPONENT_METHODS).concat((opts?.newMethods ?? []).map((m) => ({ signature: m, body: `    // TODO: implement ${extractMethodName(m)}${placeholderReturn(m)}` })));

  for (const m of methodList) {
    lines.push(`  ${m.signature}`);
    lines.push("  {");
    lines.push(m.body);
    lines.push("  }");
    lines.push("");
  }

  lines.push("}");
  return lines;
}

function generateGamemode(className: string, parent: string, methods?: string[]): string[] {
  const lines: string[] = [];
  lines.push(`class ${className}Class : ${parent}Class`);
  lines.push("{");
  lines.push("}");
  lines.push("");
  lines.push(`class ${className} : ${parent}`);
  lines.push("{");
  lines.push("  // Member variables");
  lines.push("");

  const methodList = methods?.length
    ? methods.map((m) => {
        const clean = stripOverride(m);
        const name = extractMethodName(clean);
        const params = extractParamNames(clean);
        return { signature: `override ${clean}`, body: `    ${superCall(clean, name, params)}\n    // TODO: implement` };
      })
    : GAMEMODE_METHODS;

  for (const m of methodList) {
    lines.push(`  ${m.signature}`);
    lines.push("  {");
    lines.push(m.body);
    lines.push("  }");
    lines.push("");
  }

  lines.push("}");
  return lines;
}

function generateAction(className: string, parent: string, methods?: string[]): string[] {
  const lines: string[] = [];
  lines.push(`class ${className} : ${parent}`);
  lines.push("{");

  const methodList = methods?.length
    ? methods.map((m) => {
        const clean = stripOverride(m);
        return { signature: `override ${clean}`, body: `    // TODO: implement ${extractMethodName(clean)}` };
      })
    : ACTION_METHODS;

  for (const m of methodList) {
    lines.push(`  ${m.signature}`);
    lines.push("  {");
    lines.push(m.body);
    lines.push("  }");
    lines.push("");
  }

  lines.push("}");
  return lines;
}

function generateEntity(className: string, parent: string, methods?: string[], opts?: ScriptOptions): string[] {
  const lines: string[] = [];
  lines.push(`class ${className}Class : ${parent}Class`);
  lines.push("{");
  lines.push("}");
  lines.push("");
  lines.push(`class ${className} : ${parent}`);
  lines.push("{");
  lines.push("  // Member variables");
  lines.push("");
  lines.push(...attributeLines(opts?.attributes));

  const methodList = methods?.length
    ? methods.map((m) => {
        const clean = stripOverride(m);
        return { signature: `override ${clean}`, body: `    // TODO: implement ${extractMethodName(clean)}` };
      })
    : ENTITY_METHODS;

  for (const m of methodList) {
    lines.push(`  ${m.signature}`);
    lines.push("  {");
    lines.push(m.body);
    lines.push("  }");
    lines.push("");
  }

  lines.push("}");
  return lines;
}

function generateManager(className: string, methods?: string[]): string[] {
  const lines: string[] = [];
  lines.push(`class ${className}`);
  lines.push("{");
  lines.push(`  private static ref ${className} s_Instance;`);
  lines.push("");
  lines.push(`  static ${className} GetInstance()`);
  lines.push("  {");
  lines.push("    if (!s_Instance)");
  lines.push(`      s_Instance = new ${className}();`);
  lines.push("    return s_Instance;");
  lines.push("  }");
  lines.push("");

  if (methods && methods.length > 0) {
    for (const method of methods) {
      lines.push(`  ${method}`);
      lines.push("  {");
      lines.push("    // TODO: implement");
      lines.push("  }");
      lines.push("");
    }
  }

  lines.push("}");
  return lines;
}

function generateBasic(className: string, parent: string, methods?: string[]): string[] {
  const lines: string[] = [];
  if (parent) {
    lines.push(`class ${className} : ${parent}`);
  } else {
    lines.push(`class ${className}`);
  }
  lines.push("{");

  if (methods && methods.length > 0) {
    for (const method of methods) {
      const clean = stripOverride(method);
      const keyword = parent ? "override " : "";
      lines.push(`  ${keyword}${clean}`);
      lines.push("  {");
      lines.push("    // TODO: implement");
      lines.push("  }");
      lines.push("");
    }
  } else {
    lines.push("  // TODO: implement");
    lines.push("");
  }

  lines.push("}");
  return lines;
}

function withEventMask(methods: { signature: string; body: string }[]): { signature: string; body: string }[] {
  const events = [["EOnInit", "INIT"], ["EOnFrame", "FRAME"]].filter(([n]) => methods.some((m) => extractMethodName(m.signature) === n));
  if (events.length === 0) return methods;
  const post = methods.find((m) => extractMethodName(m.signature) === "OnPostInit");
  const owner = (post && extractParamNames(post.signature).split(", ")[0]) || "owner";
  const mask = events.map(([, e]) => `    SetEventMask(${owner}, EntityEvent.${e});`).join("\n");
  if (!post) return [...methods, { signature: "override void OnPostInit(IEntity owner)", body: mask }];
  return methods.map((m) => (m === post ? { ...m, body: `${mask}\n${m.body}` } : m));
}

function quoted(s: string): string {
  return s.replace(/[\\"]/g, "\\$&");
}

function attributeLines(attributes?: ScriptAttribute[]): string[] {
  return (attributes ?? []).flatMap((a) => [
    `  [Attribute("${quoted(a.default ?? "")}"${a.desc ? `, desc: "${quoted(a.desc)}"` : ""})]`,
    `  protected ${a.type} ${a.name};`,
    "",
  ]);
}

const REPLICATED_LINES = [
  "  // Needs RplComponent on the prefab root (or a parent) to replicate.",
  "  [RplProp(onRplName: \"OnStateChanged\")]",
  "  protected int m_iState;",
  "",
  "  void SetState(int state)",
  "  {",
  "    if (!Replication.IsServer())",
  "      return;",
  "    m_iState = state;",
  "    Replication.BumpMe();",
  "  }",
  "",
  "  protected void OnStateChanged()",
  "  {",
  "    // Runs on proxies when m_iState arrives",
  "  }",
  "",
];

function stripOverride(sig: string): string {
  return sig.replace(/^\s*override\s+/, "");
}

function superCall(sig: string, name: string, params: string): string {
  const returnType = sig.match(new RegExp(`(\\S+)\\s+${name}\\s*\\(`))?.[1];
  return `${returnType && returnType !== "void" ? "return " : ""}super.${name}(${params});`;
}

function extractMethodName(sig: string): string {
  const clean = stripOverride(sig);
  const match = clean.match(/(\w+)\s*\(/);
  return match ? match[1] : clean;
}

function extractParamNames(sig: string): string {
  const match = sig.match(/\(([^)]*)\)/);
  if (!match || !match[1].trim()) return "";
  return match[1]
    .split(",")
    .map((p) => {
      const withoutDefault = p.split("=")[0].trim();
      const parts = withoutDefault.split(/\s+/);
      return parts[parts.length - 1];
    })
    .join(", ");
}

export function getScriptModuleFolder(scriptType: ScriptType): string {
  return "Scripts/Game";
}

export function getScriptFilename(className: string): string {
  return `${className}.c`;
}
