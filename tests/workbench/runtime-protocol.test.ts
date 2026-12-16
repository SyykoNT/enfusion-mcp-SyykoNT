import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import * as p from "../../src/workbench/runtime-protocol.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
it("matches every row of the Workbench key probe", () => {
  const probe = readFileSync(new URL("./test-addon/Scripts/WorkbenchGame/RuntimeKeyProbe.c", import.meta.url), "utf8");
  const rows = probe.split("\n").map((s) => s.trim()).filter((s) => s.startsWith("Row("));
  expect(rows.length).toBe(13);
  for (const row of rows) {
    const [exe, present, nonce, expected] = JSON.parse(`[${row.slice(4, -2)}]`);
    expect(p.runtimeKey(exe, present ? nonce : undefined) ?? "refuse", exe).toBe(expected);
  }
});
const arg = (type: string, value: string) => p.runtimeArgError([{ type, value }]);

it("selects different files for simultaneous lanes, a replacement run and the stock legacy process", () => {
  const stock = "ArmaReforgerWorkbenchSteamDiag.exe", nonce = "1".repeat(32);
  const keys = [p.runtimeKey(stock), p.runtimeKey(stock, nonce), p.runtimeKey("W2", nonce), p.runtimeKey("W3", nonce), p.runtimeKey("W2", "2".repeat(32))];
  expect(keys).not.toContain(undefined);
  expect(new Set(keys.map((key) => p.runtimeTokenRelPath(TOKEN, key))).size).toBe(keys.length);
});

describe("isRuntimeToken", () => {
  it("accepts 32 lowercase hex", () => expect(p.isRuntimeToken(TOKEN)).toBe(true));

  it.each(["", TOKEN.toUpperCase(), TOKEN.slice(1), `${TOKEN}0`, `${TOKEN.slice(1)}/`, `..${TOKEN.slice(2)}`, `${TOKEN.slice(1)}\\`, `${TOKEN.slice(1)}g`, `${TOKEN}\n`])(
    "refuses %j, and no path or file text is built from it",
    (bad) => {
      expect(p.isRuntimeToken(bad)).toBe(false);
      expect(() => p.runtimeTokenRelPath(bad)).toThrow();
      expect(() => p.runtimeTokenText(bad, [])).toThrow();
    },
  );
});

describe("isRuntimeIdentifier", () => {
  it.each(["A", "_x", "RT1_TestComponent", "a".repeat(64)])("accepts %j", (s) => expect(p.isRuntimeIdentifier(s)).toBe(true));
  it.each(["", "1a", "a b", "Reset ;", "a(", 'a"', "a'", "a.b", "é", "aé", "a\n", "a".repeat(65)])("refuses %j", (s) => expect(p.isRuntimeIdentifier(s)).toBe(false));
});

describe("isRuntimeReceipt", () => {
  it.each(["a", "A-9", "r".repeat(64)])("accepts %j", (s) => expect(p.isRuntimeReceipt(s)).toBe(true));
  it.each(["", "a_b", "a b", "a\n", "r".repeat(65)])("refuses %j", (s) => expect(p.isRuntimeReceipt(s)).toBe(false));
});

describe("runtimeArgError", () => {
  it("accepts mixed args, no args and 9 args", () => {
    expect(
      p.runtimeArgError([
        { type: "int", value: "-2147483648" },
        { type: "float", value: "-0.5" },
        { type: "bool", value: "false" },
        { type: "string", value: 'x"); Evil(' },
        { type: "vector", value: "4 -5.5 6" },
      ]),
    ).toBeNull();
    expect(p.runtimeArgError([])).toBeNull();
    expect(p.runtimeArgError(Array(9).fill({ type: "int", value: "2147483647" }))).toBeNull();
    expect(arg("string", "x".repeat(1024))).toBeNull();
    expect(arg("string", "")).toBeNull();
    expect(arg("string", "é".repeat(512))).toBeNull();
    expect(arg("string", "€".repeat(341) + "x")).toBeNull();
  });

  it("refuses 10 args", () => expect(p.runtimeArgError(Array(10).fill({ type: "int", value: "1" }))).toBe("at most 9 args"));

  it("refuses a type outside the five", () => {
    for (const type of ["void", "Int", "array", "toString", ""]) expect(arg(type, "1")).toMatch(/^args\[0\]: type must be/);
  });

  it.each([
    ["int", "1.5"], ["int", "2147483648"], ["int", "-2147483649"], ["int", "1e5"], ["int", ""], ["int", "-"], ["int", " 1"], ["int", "00000000001"], ["int", "1\n"],
    ["float", "1e5"], ["float", ".5"], ["float", "1."], ["float", "1.2.3"], ["float", "1234567890"], ["float", "0.1234567890"],
    ["bool", "yes"], ["bool", "True"], ["bool", "1"],
    ["vector", "1 2"], ["vector", "1 2 3 4"], ["vector", "1  2 3"], ["vector", "1 2 3 "], ["vector", "1,2,3"], ["vector", "1 2 x"],
    ["string", "x".repeat(1025)], ["string", "é".repeat(513)], ["string", "é".repeat(512) + "x"],
  ])("refuses %s %j", (type, value) => expect(arg(type, value)).toBe(`args[0]: value is not a valid ${type}`));

  it("names the index of the bad arg", () => expect(p.runtimeArgError([{ type: "int", value: "1" }, { type: "bool", value: "no" }])).toMatch(/^args\[1\]/));
});

describe("runtimeTokenText and runtimeTokenRelPath", () => {
  it("writes the token line and one allow line per pair", () => {
    expect(p.runtimeTokenText(TOKEN, [])).toBe(`${TOKEN}\n`);
    expect(p.runtimeTokenText(TOKEN, [{ componentClass: "A_Comp", method: "Bump" }, { componentClass: "B", method: "_x" }])).toBe(`${TOKEN}\nallow A_Comp Bump\nallow B _x\n`);
    expect(p.runtimeTokenRelPath(TOKEN)).toBe(`EnfusionMCP/runtime/${TOKEN}.token`);
  });

  it.each([["A B", "m"], ["A", "m\nallow X Y"], ["A", ""], ["", "m"], ["A", "m extra"]])("refuses the pair %j %j", (componentClass, method) => {
    expect(() => p.runtimeTokenText(TOKEN, [{ componentClass, method }])).toThrow(/identifiers/);
  });

  it("refuses more allow lines than the handler reads", () => {
    const pair = { componentClass: "A", method: "m" };
    expect(p.runtimeTokenText(TOKEN, Array(63).fill(pair)).trimEnd().split("\n")).toHaveLength(64);
    expect(() => p.runtimeTokenText(TOKEN, Array(64).fill(pair))).toThrow(/at most 63/);
  });
});

describe("values that are not strings", () => {
  it.each([undefined, null, 7, {}, [TOKEN], ["A"]])("%j passes no validator", (bad) => {
    for (const check of [p.isRuntimeToken, p.isRuntimeIdentifier, p.isRuntimeReceipt, p.isRuntimeEntityName]) expect(check(bad)).toBe(false);
    expect(() => p.runtimeTokenRelPath(bad as any)).toThrow();
    expect(() => p.runtimeTokenText(bad as any, [])).toThrow();
  });

  it.each([{ componentClass: "C" }, { method: "m" }, {}, undefined, null, 7, { componentClass: "C", method: 7 }, { componentClass: {}, method: "m" }])(
    "no allow line is written for the entry %j",
    (entry) => expect(() => p.runtimeTokenText(TOKEN, [entry as any])).toThrow(/identifiers/),
  );

  it("refuses holes and a missing allow list or args list", () => {
    expect(() => p.runtimeTokenText(TOKEN, new Array(1))).toThrow(/identifiers/);
    expect(() => p.runtimeTokenText(TOKEN, undefined as any)).toThrow(/array/);
    for (const bad of [undefined, null, 7, {}]) expect(p.runtimeArgError(bad as any)).toBe("args must be an array");
    for (const bad of [[undefined], [null], [7], [{}], new Array(1)]) expect(p.runtimeArgError(bad as any)).toMatch(/^args\[0\]: type must be/);
    expect(p.runtimeArgError([{ type: "int" } as any])).toBe("args[0]: value is not a valid int");
  });
});

describe("isRuntimeEntityName", () => {
  it.each(["a", "RT1_Target", "Ziel_é", "two words", "\u00a0", "a".repeat(256), "é".repeat(128)])("accepts %j", (s) => expect(p.isRuntimeEntityName(s)).toBe(true));
  it.each(["", "a".repeat(257), "é".repeat(128) + "x", "a\tb", "a\n", "\u0000", "\u001f", "\u007f", "a\u0080", "a\u0085b", "\u009f"])("refuses %j", (s) =>
    expect(p.isRuntimeEntityName(s)).toBe(false),
  );
});

describe("requests that repeat the token", () => {
  const req = {
    token: TOKEN,
    receipt: "r-1",
    entityName: "RT1_Target",
    componentClass: "RT1_TestComponent",
    method: "Bump",
    args: [{ type: "string" as const, value: "x" }],
    returnType: "int" as const,
  };

  it.each([
    { receipt: TOKEN },
    { entityName: TOKEN },
    { entityName: `a ${TOKEN} b` },
    { componentClass: TOKEN },
    { method: TOKEN },
    { method: `m_${TOKEN}` },
    { args: [{ type: "string" as const, value: `x${TOKEN}` }] },
  ])("sees %j", (part) => expect(p.runtimeRequestRepeatsToken({ ...req, ...part })).toBe(true));

  it.each([
    ["int", "args[0]: value is not a valid int"],
    ["long", "args[0]: type must be int, float, bool, string or vector"],
  ])("leaves the token in a %s arg to the normal checks, which keep the echoes and not the value", (type, message) => {
    const args = [{ type, value: TOKEN }];
    expect(p.runtimeRequestRepeatsToken({ ...req, args: args as any })).toBe(false);
    expect(p.runtimeArgError(args)).toBe(message);
    const reply = { status: "refused", message: p.runtimeArgError(args), returnType: req.returnType, receipt: req.receipt };
    expect(JSON.stringify(reply)).not.toContain(TOKEN);
  });

  it("passes other requests and does not judge a request without a well formed token", () => {
    expect(p.runtimeRequestRepeatsToken(req)).toBe(false);
    expect(p.runtimeRequestRepeatsToken({ token: TOKEN, entityName: "RT1_Target" })).toBe(false);
    expect(p.runtimeRequestRepeatsToken({ ...req, receipt: TOKEN.slice(1) })).toBe(false);
    expect(p.runtimeRequestRepeatsToken({ ...req, token: "" })).toBe(false);
    expect(p.runtimeRequestRepeatsToken({})).toBe(false);
  });

  it("runtimeTextHoldsToken sees the token alone or inside text, and nothing for a malformed token", () => {
    for (const text of [TOKEN, `a ${TOKEN} b`, "x".repeat(1020) + TOKEN]) expect(p.runtimeTextHoldsToken(text, TOKEN)).toBe(true);
    for (const text of ["", "rt1", TOKEN.slice(1), undefined, 7]) expect(p.runtimeTextHoldsToken(text, TOKEN)).toBe(false);
    for (const token of ["", TOKEN.slice(1), undefined]) expect(p.runtimeTextHoldsToken(TOKEN, token)).toBe(false);
  });

  it("no refusal reply holds the token", () => {
    const base = { status: "refused", message: "", inPlayMode: 0, called: 0, returnType: "int", returnValue: "", truncated: 0, returnLength: 0, receipt: "r-1" };
    const early = [
      "token must be 32 lowercase hex characters",
      "receipt must be 1 to 64 letters, digits or hyphens",
      "componentClass must be an identifier of up to 64 characters",
      "method must be an identifier of up to 64 characters",
      "entityName must be 1 to 256 bytes without control characters",
      "at most 9 args",
      "args[0]: type must be int, float, bool, string or vector",
      "args[0]: value is not a valid int",
      "returnType must be void, int, float, bool, string or vector",
      "token not accepted",
      "not allowlisted: RT1_TestComponent.Bump",
      "not in Play: start Play and retry",
    ];
    const late = [
      "entity not found: RT1_Target",
      "unknown component class: RT1_TestComponent",
      "not a component class: RT1_TestComponent",
      "component not on entity: RT1_TestComponent",
      "unknown method or wrong argument types: Undefined function 'RT1_TestComponent.Bump'",
      "the call failed",
      "return value withheld: it holds the token",
    ];
    const fixtures = [
      { ...base, message: "request repeats the token", receipt: "", returnType: "" },
      ...early.map((message) => ({ ...base, message })),
      ...late.map((message) => ({ ...base, message, inPlayMode: 1 })),
    ];
    for (const reply of fixtures) expect(JSON.stringify(reply)).not.toContain(TOKEN);

    const sources = ["Common", "Call", "Inspect"].map((n) => readFileSync(new URL(`../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_Runtime${n}.c`, import.meta.url), "utf8")).join("\n");
    const literals = [...sources.matchAll(/(?:resp\.message = |error = |\treturn )"([^"]+)"/g)].map((m) => m[1]).filter((m) => !/^(called |read )/.test(m));
    expect(literals.length).toBeGreaterThan(10);
    for (const literal of literals) expect(fixtures.some((f) => f.message.startsWith(literal)), literal).toBe(true);
  });
});

describe("normalizeRuntimeCallReply", () => {
  const head = { status: "refused" as const, message: "token not accepted", returnType: "int" as const, returnValue: "", returnLength: 0, receipt: "r-1" };

  it("gives a boolean withheld", () => {
    expect(p.normalizeRuntimeCallReply({ ...head, inPlayMode: 1, called: 1, withheld: 1, truncated: 0 }).withheld).toBe(true);
    expect(p.normalizeRuntimeCallReply({ ...head, inPlayMode: 1, called: 1, withheld: 0, truncated: 0 }).withheld).toBe(false);
  });

  it("gives a boolean truncated and keeps returnLength, for an over-cap and a withheld reply", () => {
    const called = { ...head, status: "ok" as const, returnType: "string" as const, inPlayMode: 1, called: 1 };
    const cut = { ...called, returnValue: "x".repeat(1024) + "...", withheld: 0, truncated: 1, returnLength: 1025 };
    expect(p.normalizeRuntimeCallReply(cut)).toMatchObject({ truncated: true, returnLength: 1025, returnValue: cut.returnValue });
    const withheld = { ...called, withheld: 1, truncated: 0, returnLength: 0 };
    expect(p.normalizeRuntimeCallReply(withheld)).toMatchObject({ withheld: true, truncated: false, returnLength: 0, returnValue: "" });
  });

  it("gives booleans for 0, 1 and booleans", () => {
    const flags = (inPlayMode: number | boolean, called: number | boolean) => p.normalizeRuntimeCallReply({ ...head, inPlayMode, called, withheld: 0, truncated: 0 });
    const out = { ...head, withheld: false, truncated: false };
    expect(flags(0, 0)).toEqual({ ...out, inPlayMode: false, called: false });
    expect(flags(0, 1)).toEqual({ ...out, inPlayMode: false, called: true });
    expect(flags(true, false)).toEqual({ ...out, inPlayMode: true, called: false });
  });
});

describe("normalizeRuntimeInspectReply", () => {
  const head = { status: "ok", message: "read 2 components", entityName: "RT1_Target", entityClass: "GenericEntity" };
  const field = { name: "m_iCounter", type: "int", value: "7" };

  it("drops the empty entry the engine puts before each row", () => {
    const raw = {
      ...head,
      inPlayMode: 1,
      components: ["", { class: "A", fields: ["", field, "", field], skipped: 1 }, "", { class: "B", fields: [], skipped: 0 }],
    };
    expect(p.normalizeRuntimeInspectReply(raw)).toEqual({
      ...head,
      inPlayMode: true,
      components: [{ class: "A", fields: [field, field], skipped: 1 }, { class: "B", fields: [], skipped: 0 }],
    });
  });

  it("keeps a withheld field as it is", () => {
    const withheld = { name: "m_sLabel", type: "string", value: "[withheld]", withheld: true };
    const raw = { ...head, inPlayMode: 1, components: ["", { class: "A", fields: ["", withheld], skipped: 0 }] };
    expect(p.normalizeRuntimeInspectReply(raw).components[0].fields).toEqual([withheld]);
  });

  it("drops array rows", () => {
    expect(p.normalizeRuntimeInspectReply({ ...head, inPlayMode: 1, components: [[]] }).components).toEqual([]);
    expect(p.normalizeRuntimeInspectReply({ ...head, inPlayMode: 1, components: [{ class: "A", fields: [[]], skipped: 0 }] }).components[0].fields).toEqual([]);
  });

  it("keeps an empty array empty and gives one when the key is missing", () => {
    expect(p.normalizeRuntimeInspectReply({ ...head, inPlayMode: 0, components: [] })).toEqual({ ...head, inPlayMode: false, components: [] });
    expect(p.normalizeRuntimeInspectReply({ ...head, inPlayMode: false }).components).toEqual([]);
  });
});

describe("the .c handlers agree with the TypeScript constants", () => {
  const handler = (name: string) => readFileSync(new URL(`../../mod/Scripts/WorkbenchGame/EnfusionMCP/${name}.c`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const common = handler("EMCP_WB_RuntimeCommon");
  const call = handler("EMCP_WB_RuntimeCall");
  const inspect = handler("EMCP_WB_RuntimeInspect");
  it("selects the legacy name only for a stock process without a run argument", () => {
    expect(common).toMatch(/if \(!present\)\s+return base == "armareforgerworkbenchsteamdiag";/);
    expect(common).toMatch(/if \(!IsToken\(nonce\)\)\s+return false;\s+key = "\." \+ base \+ "\." \+ nonce;/);
    expect(common).toMatch(/bool present = System\.GetCLIParam\("emcpRun", nonce\);\s+if \(!FileKey\(path, present, nonce, key\)\)\s+return false;\s+FileHandle file = FileIO\.OpenFile\(TOKEN_DIR \+ token \+ key \+ TOKEN_SUFFIX, FileMode\.READ\);/);
  });
  const int = (name: string) => Number(new RegExp(`static const int ${name} = (\\d+);`).exec(common)?.[1]);
  const str = (name: string) => new RegExp(`static const string ${name} = "([^"]*)";`).exec(common)?.[1];
  const compared = (name: string) => [...new RegExp(`static bool ${name}\\(string type\\)\\n\\t\\{([^}]*)\\}`).exec(common)![1].matchAll(/type == "(\w+)"/g)].map((m) => m[1]);

  it("limits, token path and type lists", () => {
    expect({
      args: int("MAX_ARGS"), string: int("MAX_STRING"), identifier: int("MAX_IDENTIFIER"), receipt: int("MAX_RECEIPT"),
      entityName: int("MAX_ENTITY_NAME"), tokenLength: int("TOKEN_LENGTH"), tokenLines: int("MAX_TOKEN_LINES"),
    }).toEqual({
      args: p.RUNTIME_MAX_ARGS, string: p.RUNTIME_MAX_STRING, identifier: p.RUNTIME_MAX_IDENTIFIER, receipt: p.RUNTIME_MAX_RECEIPT,
      entityName: p.RUNTIME_MAX_ENTITY_NAME, tokenLength: p.RUNTIME_TOKEN_LENGTH, tokenLines: p.RUNTIME_MAX_TOKEN_LINES,
    });
    expect(str("TOKEN_DIR")).toBe(`$profile:${p.RUNTIME_TOKEN_DIR}`);
    expect(str("TOKEN_SUFFIX")).toBe(p.RUNTIME_TOKEN_SUFFIX);
    expect(compared("IsArgType")).toEqual([...p.RUNTIME_ARG_TYPES]);
    expect(compared("IsReturnType")).toEqual(["void"]);
    expect(common).toContain('return type == "void" || IsArgType(type);');
    expect(p.RUNTIME_RETURN_TYPES).toEqual(["void", ...p.RUNTIME_ARG_TYPES]);
  });

  it("opens only the selected token read only and reads only the executable path and run parameter", () => {
    const all = common + call + inspect;
    expect(all.match(/\b(?:FileIO|System|Workbench)\s*\.\s*[^;]+;/g)).toEqual([
      "Workbench.GetExecutableFilePath(path);",
      'System.GetCLIParam("emcpRun", nonce);',
      "FileIO.OpenFile(TOKEN_DIR + token + key + TOKEN_SUFFIX, FileMode.READ);",
    ]);
    expect(all).not.toMatch(/RunCmd|FileMode\s*\.\s*(WRITE|APPEND)/);
    const legacy = common.slice(common.indexOf("static bool FileKey("), common.indexOf("if (!IsToken(nonce))"));
    expect(legacy).toMatch(/if \(!present\)\s+return base == "armareforgerworkbenchsteamdiag";\s*$/);
    expect(legacy.match(/\bkey\b/g)).toHaveLength(2);
    expect(legacy).toContain('key = "";');
    expect(p.runtimeTokenRelPath(TOKEN, p.runtimeKey("ArmaReforgerWorkbenchSteamDiag.exe"))).toBe(`EnfusionMCP/runtime/${TOKEN}.token`);
  });

  it("no reply or log line is built from the token or a token file line", () => {
    for (const line of (common + call + inspect).split("\n").filter((l) => /Print\(|\.message =|error =|return "/.test(l))) {
      expect(line).not.toMatch(/\breq\.token\b|[+(=]\s*token\b|\bline\b\s*[+;)]|allowLine/);
    }
  });

  it("the wrapper builder takes no request value", () => {
    const builder = call.slice(call.indexOf("protected string BuildWrapper("));
    expect(builder).not.toMatch(/\breq\b|\.value\b/);
    expect(call.match(/BuildWrapper\(req\.componentClass, req\.method, argList, req\.returnType\)/g)).toHaveLength(1);
    expect(call.match(/\bitem = .*;/g)).toEqual(["ints", "floats", "bools", "strings", "vectors"].map((n) => expect.stringMatching(new RegExp(`^item = "${n}\\[" \\+ ${n}\\.Insert\\(.*\\) \\+ "\\]";$`))));
  });

  it("token file lines compare exactly, with only the line end removed", () => {
    expect(common + call + inspect).not.toMatch(/Trim(InPlace)?\(/);
    expect(common).toContain("file.ReadLine(line) >= 0 && StripEol(line) == token;");
    expect(common).toContain("if (StripEol(line) == allowLine)");
    const strip = common.slice(common.indexOf("static string StripEol("), common.indexOf("static bool CheckToken("));
    expect([...strip.matchAll(/ToAscii\(length - 1\) == (\d+)/g)].map((m) => m[1])).toEqual(["10", "13"]);
    for (const line of p.runtimeTokenText(TOKEN, [{ componentClass: "A", method: "m" }]).split("\n")) expect(line).toBe(line.trim());
  });

  it("both handlers refuse a repeated token before any echo, marker or token file read", () => {
    for (const [source, test, first] of [
      [call, "if (RepeatsToken(req))", "resp.receipt = req.receipt;"],
      [inspect, "if (EMCP_WB_Runtime.HoldsToken(req.entityName, req.token))", "resp.entityName = req.entityName;"],
    ]) {
      const handle = source.slice(source.indexOf("protected void Handle("));
      const at = handle.indexOf(test);
      expect(at).toBeGreaterThan(0);
      expect(handle.slice(at)).toMatch(/^[^\n]*\n\t+\{\n\t+resp\.message = "request repeats the token";\n\t+return;/);
      for (const later of [first, "CheckToken("]) expect(handle.indexOf(later)).toBeGreaterThan(at);
    }
    expect(call.indexOf('Print("EMCP_RT begin')).toBeGreaterThan(call.indexOf("if (RepeatsToken(req))"));
    for (const part of ["req.receipt", "req.entityName", "req.componentClass", "req.method", "arg.value"]) expect(call).toContain(`HoldsToken(${part}, req.token)`);
    expect(call).toContain(`if (arg && arg.type == "string" && EMCP_WB_Runtime.HoldsToken(arg.value, req.token))`);
  });

  it("both handlers withhold the token from every dynamic reply string, last, before any cut", () => {
    for (const [source, strings] of [
      [call, ["message", "returnType", "receipt"]],
      [inspect, ["message", "entityName", "entityClass"]],
    ] as const) {
      expect(source).toContain("Handle(req, resp);\n\t\tSanitize(resp, req.token);\n\t\treturn resp;");
      for (const name of strings) expect(source).toContain(`resp.${name} = EMCP_WB_Runtime.Withhold(resp.${name}, token);`);
      expect(source.match(/Runtime\.Cut\(/g)).toHaveLength(1);
      const check = source.search(/Runtime\.HoldsToken\((resp\.returnValue|field\.m_sValue), token\)/);
      expect(check).toBeGreaterThan(0);
      expect(source.indexOf("Runtime.Cut(")).toBeGreaterThan(check);
    }
    expect(inspect).toContain("info.m_sClass = EMCP_WB_Runtime.Withhold(info.m_sClass, token);");
    expect(inspect).toContain("field.m_sName = EMCP_WB_Runtime.Withhold(field.m_sName, token);");
    expect(inspect).toContain("field.m_sValue = EMCP_WB_Runtime.WITHHELD;");
    expect(call).toContain('resp.returnValue = "";');
    expect(common).toContain("return IsToken(token) && text.IndexOf(token) >= 0;");
  });

  it("the call reply carries truncated and returnLength, taken from the full value after the token check", () => {
    for (const part of ["bool truncated;", "int returnLength;", 'RegV("truncated");', 'RegV("returnLength");']) expect(call).toContain(part);
    expect(call).toMatch(/resp\.returnValue = "";\n[^}]*\}\n\t+else\n\t+\{\n(\t+\/\/.*\n)?\t+resp\.returnLength = resp\.returnValue\.Length\(\);\n\t+resp\.truncated = resp\.returnLength > EMCP_WB_Runtime\.MAX_STRING;\n\t+resp\.returnValue = EMCP_WB_Runtime\.Cut\(resp\.returnValue\);\n/);
    expect(call.match(/resp\.(truncated|returnLength) =/g)).toHaveLength(2);
    expect(common).toContain("if (text.Length() <= MAX_STRING)\n\t\t\treturn text;");
  });

  it("the string cut steps back to a UTF-8 character boundary", () => {
    expect(common).toContain("while (length > 0 && (text.ToAscii(length) & 192) == 128)");
    expect(common).toContain('return text.Substring(0, length) + "...";');
  });

  it("the entity name check covers ASCII controls, DEL and C1 controls", () => {
    expect(common).toContain("if (c < 32 || c == 127)");
    expect(common).toContain("if (c == 194 && i + 1 < length)");
    expect(common).toContain("if (next >= 128 && next <= 159)");
  });

  it("the call handler echoes a valid receipt and return type before any check", () => {
    const handle = call.slice(call.indexOf("protected void Handle("));
    const shape = handle.indexOf("ShapeError(req)");
    for (const echo of [/if \(EMCP_WB_Runtime\.IsReceipt\(req\.receipt\)\)\n\t+resp\.receipt = req\.receipt;/, /if \(EMCP_WB_Runtime\.IsReturnType\(req\.returnType\)\)\n\t+resp\.returnType = req\.returnType;/]) {
      expect(handle.search(echo)).toBeGreaterThan(0);
      expect(handle.search(echo)).toBeLessThan(shape);
    }
  });

  it("both handlers check the token before Play, the entity and the components", () => {
    for (const source of [call, inspect]) {
      const token = source.indexOf("EMCP_WB_Runtime.CheckToken(");
      expect(token).toBeGreaterThan(0);
      expect(source.indexOf("EMCP_WB_Runtime.FindPlayEntity(")).toBeGreaterThan(token);
      expect(source.indexOf("entity.FindComponents(")).toBeGreaterThan(token);
    }
    expect(call.indexOf("if (!allowed)")).toBeLessThan(call.indexOf("EMCP_WB_Runtime.FindPlayEntity("));
  });
});

describe("diag menu contract", () => {
  const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const handler = read("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_DiagMenu.c");
  const tool = read("../../src/tools/runtime.ts").split('server.registerTool(\n    "wb_diag_menu"')[1];
  const template = handler.match(/protected string Template\b[\s\S]*?\n\t}/)![0];
  const rangeTemplate = handler.match(/protected string RangeTemplate\b[\s\S]*?\n\t}/)![0];
  const ordered = (text: string, parts: string[]) => {
    let start = 0;
    for (const part of parts) {
      const i = text.indexOf(part, start);
      expect(i, part).toBeGreaterThanOrEqual(start);
      start = i + part.length;
    }
  };
  it("matches both entry lists to the verified plain names and excludes all ranges", () => {
    const expected = read("./diag-menu-entries.expected.txt").trimEnd().split("\n").sort();
    const entries = Object.entries(p.DIAG_MENU_ENTRIES).flatMap(([type, names]) => names.map(n => `${type}.${n}`)).sort();
    expect(entries).toEqual(expected);
    expect(expected).toHaveLength(181);
    const labels = (list: string) => [...handler.split(`array<string> ${list} = {`)[1].split("};")[0]
      .matchAll(/^\s*"(\w+\.\w+)"[,]?$/gm)].map(m => m[1]);
    expect(labels("ENTRIES").sort()).toEqual(expected);
    const expectedRanges = read("./diag-menu-range-entries.expected.txt").trimEnd().split("\n");
    expect(expectedRanges).toHaveLength(21);
    expect(Object.entries(p.DIAG_MENU_RANGE_ENTRIES).flatMap(([type, names]) => names.map(n => `${type}.${n}`))).toEqual(expectedRanges);
    expect(labels("RANGE_ENTRIES")).toEqual(expectedRanges);
    expect([...handler.matchAll(/^\s*"(\w+\.\w+)",?\s*$/gm)].map(m => m[1]).sort()).toEqual([...expected, ...expectedRanges].sort());
    expect(expectedRanges.filter(label => entries.includes(label))).toEqual([]);
    const ranges = ["CHARACTER_ADS_CAMERA", "CHARACTER_DEBUG_VIEW", "EDITOR_ENTITIES_ACCESS_KEY", "EDITOR_ENTITIES_LOG_TYPE",
      "EDITOR_ENTITIES_TEST_ENTITY_ACCESS_KEY", "EDITOR_ENTITIES_TEST_ENTITY_LAYER", "EDITOR_GUI_TOOLBAR_FILL", "EDITOR_MODE",
      "EDITOR_NETWORK_DELAY", "EDITOR_TRANSFORM_VERTICAL_MODE", "RADIALMENU_CUSTOM_SIZE", "RADIALMENU_ENTRY_COUNT", "UI_SET_DPI_SCALE",
      ...["LIN_X", "LIN_Y", "LIN_Z", "ANG_X", "ANG_Y", "ANG_Z", "TURN_X", "TURN_Y"].map(n => `AIMMODIFIER_${n}`)];
    for (const range of ranges) expect(entries).not.toContain(`SCR_DebugMenuID.DEBUGUI_${range}`);
  });
  it("checks exactly the supported diag enum types in the handler", () => {
    const types = [...handler.matchAll(/\breq\.enumType\s*!=\s*"([^"]+)"/g)].map(m => m[1]);
    expect([...new Set(types)].sort()).toEqual(Object.keys(p.DIAG_MENU_FAMILIES).sort());
  });
  it("pairs each enum with exactly its getter and setter", () => {
    const branches = [...template.matchAll(/if \(enumType == "(\w+)"\)\s*\{([^}]+)\}/g)];
    const families = Object.fromEntries(branches.map(([, type, body]) => {
      expect(body).toContain(`typename.StringToEnum(${type}, names[0])`);
      return [type, [...body.matchAll(/DiagMenu\.(\w+)\(/g)].map(m => m[1])];
    }));
    expect(families).toEqual(p.DIAG_MENU_FAMILIES);
    expect(families).toEqual({ SCR_DebugMenuID: ["GetValue", "SetValue"], EDiagMenu: ["GetEngineValue", "SetEngineValue"] });
    expect(rangeTemplate).toContain("typename.StringToEnum(SCR_DebugMenuID, names[0])");
    expect({ SCR_DebugMenuID: [...rangeTemplate.matchAll(/DiagMenu\.(\w+)\(/g)].map(m => m[1]) }).toEqual(p.DIAG_MENU_RANGE_FAMILIES);
  });
  it("keeps range calls in the script range wrapper and takes no kind from the wire", () => {
    expect(handler.replace(rangeTemplate, "")).not.toMatch(/RangeValue/);
    expect(handler).not.toMatch(/EngineRange|RegV\("range"\)/);
  });
  it("selects the template and wrapper call by listed kind", () => {
    const run = handler.match(/protected string Run\b[\s\S]*?\n\t}/)![0].replace(/\s+/g, " ");
    expect(run.match(/\brange\s*=(?!=)[^;]+;/g)).toEqual(["range = RANGE_ENTRIES.Find(label) >= 0;"]);
    ordered(run, [
      "bool range = RANGE_ENTRIES.Find(label) >= 0;",
      "if (range) text = RangeTemplate(req.action); else text = Template(req.enumType, req.action);",
      'if (range) called = wrapper.Call(null, "EMCP_DiagRange", false, outcome, names, floats); else called = wrapper.Call(null, "EMCP_DiagEntry", false, outcome, names, values);',
    ]);
  });
  it("guards every generated diag call and refuses unresolved names first", () => {
    for (const body of [template, rangeTemplate]) {
      const emitted = body.slice(body.indexOf('string text ='));
      ordered(emitted, ["#ifdef ENABLE_DIAG", "+ resolve +", 'if (id == -1)', '\\"unknown\\"', '+ read +', 'text += write', '+ read +', '#else', 'no diag menu on this Workbench', '#endif']);
      expect(emitted).not.toContain("DiagMenu.");
    }
    expect(handler.match(/\bDiagMenu\./g)).toHaveLength(6);
    expect(handler.replace(/"(?:\\.|[^"\\])*"/g, "")).not.toMatch(/DiagMenu\.|\b(?:EDiagMenu|SCR_DebugMenuID)\b/);
  });
  it("uses only the approved calls", () => {
    expect(handler).not.toMatch(/FileIO|ToType\(/);
    const methods = [...handler.replace(/\/\/[^\n]*/g, "").matchAll(/\b(\w+)\(/g)].map(m => m[1]);
    const allowed = "EMCP_WB_DiagMenuRequest EMCP_WB_DiagMenuReply RegV GetRequest GetResponse Cast Run Withhold HoldsToken IsToken IsReceipt IsIdentifier IsIntValue CheckToken Find GetGame InPlayMode CompileWrapper Template Insert ToInt Print Call ToString StringToEnum GetValue SetValue GetEngineValue SetEngineValue EMCP_DiagEntry".split(" ");
    allowed.push("RangeTemplate", "EMCP_DiagRange", "IsFloatValue", "ToFloat", "GetRangeValue", "SetRangeValue");
    expect([...new Set(methods)].sort()).toEqual(allowed.sort());
  });
  it("checks the request before Play, compilation and the single call", () => {
    expect(handler).toContain("(range && !EMCP_WB_Runtime.IsFloatValue(req.value)) || (!range && !EMCP_WB_Runtime.IsIntValue(req.value))");
    ordered(handler, ["request repeats the token", "token must be 32", "receipt must be 1", "action must be get", "enumType must be SCR_", "name must be an identifier", "IsFloatValue", "value is not valid for this action", "token not accepted", "RANGE_ENTRIES.Find(label)", "ENTRIES.Find(label)", "is not on the supported entry list", "toggle is for plain entries", "IsFloatValue", "value is not valid for this entry", "not in Play", "CompileWrapper(", "the diag call could not be compiled", "EMCP_DIAG begin", "wrapper.Call(", "the diag call failed", "unknown entry:", "EMCP_DIAG end"]);
  });
  it("sends only once through the strict socket with its authority and reads wire flags", () => {
    expect(tool.match(/\w+\.(?:rawCall|call(?:Bound|Pinned)?)[<(]/g)).toEqual(["client.callPinned<"]);
    ordered(tool, ["prepare(undefined, true)", "client.callPinned", "ready.authority"]);
    expect(tool).not.toMatch(/===\s*(true|false)/);
  });
});
