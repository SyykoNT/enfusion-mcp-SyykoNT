import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { enforceFunctions, enforceTypes } from "../enforce.js";

const source = readFileSync(new URL("../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_ArrayEdit.c", import.meta.url), "utf8");

const holderType = (vars: [string, string][]) => ({ GetVariableCount: () => vars.length, GetVariableName: (i: number) => vars[i][0], GetVariableType: (i: number) => vars[i][1] });
enforceTypes({ AR1_Holder: holderType([["m_aB", "array<bool>"], ["m_aI", "array<int>"], ["m_aE", "array<EKind>"]]) });

class Box {
  fields: Record<string, string | null> = {};
  arrays: Record<string, Box[] | null> = {};
  unset = new Set<string>();
  components: Box[] = [];
  constructor(public cls = "Item", fields: Record<string, string | null> = {}, public ancestor: Box | null = null) {
    this.fields = { ...fields };
  }
  private names = () => [...Object.keys(this.fields), ...Object.keys(this.arrays)];
  GetClassName() { return this.cls; }
  GetNumVars() { return this.names().length; }
  GetVarName(i: number) { return this.names()[i]; }
  GetVarIndex(name: string) { return this.names().indexOf(name); }
  GetDataVarType(i: number) { return this.names()[i] in this.arrays ? "OBJECT_ARRAY" : "STRING"; }
  GetObjectArray(name: string) {
    const list = this.arrays[name];
    return list ? { Count: () => list.length, Get: (i: number) => list[i] } : null;
  }
  IsVariableSet(name: string) { return !this.unset.has(name); }
  IsVariableSetDirectly(name: string) { return !this.unset.has(name); }
  GetAncestor() { return this.ancestor; }
  GetResourceName() { return `{0123456789ABCDEF}${this.cls}.et`; }
  GetComponentCount() { return this.components.length; }
  GetComponent(i: number) { return this.components[i]; }
}

const component = (members: Box[] | null, ancestor: Box | null = null) => {
  const c = new Box("Comp", {}, ancestor);
  c.arrays.m_aO = members;
  return c;
};
const entity = (comp: Box, ancestor: Box | null = null) => {
  const e = new Box("Entity", {}, ancestor);
  e.components = [comp];
  return e;
};
const item = (tag: string, ancestor: Box | null = null) => new Box("Item", { m_sTag: tag }, ancestor);
const TARGET = { m_sComponent: "Comp", m_iComponent: 0, m_aSteps: [], m_aPath: [], m_sKey: "m_aO", m_eType: "OBJECT_ARRAY" };

const rules = enforceFunctions(
  source,
  ["Fail", "Magnitude", "SameFloat", "SameItem", "SameItems", "EngineText", "ShownItem", "Shown", "IsName", "IndexRefusal", "InsertItem", "IsValueArray", "TypeName",
    "HoldsMember", "LevelHolds", "InheritedRefusal", "Fingerprint", "ReadClasses", "ReadMembers", "VerifyMembers", "VerifySaved", "RunObjects", "DeclaredElement", "IntegerItemRefusal"],
  {
    DataVarType: new Proxy({}, { get: (_t, name) => name }),
    IEntitySource: { Cast: (x: unknown) => x },
    Owner: (entSrc: Box) => entSrc.components[0],
    Resolve: (_e: Box, _path: string, key: string) => key === "floats" ? { ...TARGET, m_eType: "SCALAR_ARRAY" } : TARGET,
    FieldText: (cont: Box, _v: number, name: string) => (cont.fields[name] === null ? "" : `=${cont.fields[name]}`),
    ReadItems: (box: Box, key: string, _type: string, got: string[]) => { got.push(box.fields[key]!); return true; },
    ToNumber: (text: string, set: (v: number) => void) => { set(Number(text)); return Number.isFinite(Number(text)); },
  }
);

function editor(entSrc: Box, after: (list: Box[]) => void = () => {}) {
  const mutations: string[] = [];
  const list = () => entSrc.components[0].arrays.m_aO!;
  return {
    mutations,
    BeginEntityAction() {},
    EndEntityAction() {},
    CreateObjectArrayVariableMember(_top: Box, _path: unknown, _key: string, cls: string, at: number) {
      mutations.push("create");
      list().splice(at < 0 ? list().length : at, 0, new Box(cls, { m_sTag: "new" }));
      return true;
    },
    RemoveObjectArrayVariableMember(_top: Box, _path: unknown, _key: string, at: number) {
      mutations.push("remove");
      list().splice(at, 1);
      after(list());
      return true;
    },
  };
}
const response = (action: string) => ({ action, status: "", message: "", index: -1, countBefore: 0, countAfter: 0, item: "", items: [] as string[], m_aPrints: [] as string[], m_bEngineCalled: false });
const run = (api: ReturnType<typeof editor>, entSrc: Box, action: string, at = -1, value = "") => rules.RunObjects(api, entSrc, TARGET, response(action), value, at);

describe("removing an object array item of a prefab instance", () => {
  const inheritedItem = item("b0");
  const prefab = () => entity(component([inheritedItem]));
  const instance = () => {
    const base = prefab();
    return entity(component([inheritedItem, item("b1", item("b1")), item("local")], base.components[0]), base);
  };

  it("removes an item added on the instance, with one engine mutation", () => {
    const e = instance();
    const api = editor(e);
    const r = run(api, e, "removeArrayItem", 2);
    expect(r.message).toBe("Written and read back");
    expect(r.countAfter).toBe(2);
    expect(api.mutations).toEqual(["remove"]);
  });

  it.each([
    ["inherited and not overridden", 0],
    ["inherited and overridden", 1],
  ])("refuses an item that is %s, with no engine mutation", (_n, at) => {
    const e = instance();
    const api = editor(e);
    const r = run(api, e, "removeArrayItem", at);
    expect(r.status).toBe("error");
    expect(r.message).toContain("comes from an ancestor prefab");
    expect(api.mutations).toEqual([]);
  });

  it("refuses an item the prefab added before the instance has its own override", () => {
    const base = prefab();
    const e = entity(base.components[0], base);
    const api = editor(e);
    const r = run(api, e, "removeArrayItem", 0);
    expect(r.message).toContain("comes from an ancestor prefab {0123456789ABCDEF}Entity.et");
    expect(api.mutations).toEqual([]);
  });

  it("adds on an instance and removes that item again", () => {
    const base = prefab();
    const e = entity(component([inheritedItem], base.components[0]), base);
    const api = editor(e);
    expect(run(api, e, "addArrayItem", -1, "Item").status).toBe("ok");
    expect(run(api, e, "removeArrayItem", 1).status).toBe("ok");
    expect(api.mutations).toEqual(["create", "remove"]);
    expect(e.components[0].arrays.m_aO).toEqual([inheritedItem]);
  });
});

describe("object array snapshots", () => {
  const two = () => entity(component([item("a"), item("b")]));

  it.each([
    ["a field that cannot be read", () => new Box("Item", { m_sTag: null })],
    ["a list that cannot be read", () => {
      const m = item("x");
      m.arrays.m_aSub = null;
      return m;
    }],
    ["more levels than the snapshot reads", () => {
      let m = item("deep");
      for (let i = 0; i < 8; i++) {
        const parent = item("p");
        parent.arrays.m_aSub = [m];
        m = parent;
      }
      return m;
    }],
  ])("refuses before the write when a member has %s", (_n, member) => {
    const e = entity(component([item("a"), member()]));
    const api = editor(e);
    const r = run(api, e, "removeArrayItem", 0);
    expect(r.status).toBe("error");
    expect(r.message).toContain("could not be verified. Nothing was changed.");
    expect(api.mutations).toEqual([]);
  });

  it("an array nobody set is a verified empty one; a set array with no list is a failed read", () => {
    const c = component(null);
    expect(rules.VerifyMembers(c, "m_aO", [])).toBe("the array could not be read");
    c.unset.add("m_aO");
    expect(rules.VerifyMembers(c, "m_aO", [])).toBe("");
    expect(rules.VerifyMembers(c, "m_aNone", [])).toBe("the array could not be read");
  });

  it("removing the sole item reads back as empty, and a failed read after it is an error", () => {
    const ok = entity(component([item("a")]));
    expect(run(editor(ok), ok, "removeArrayItem", 0).status).toBe("ok");

    const e = entity(component([item("a")]));
    const api = editor(e, () => (e.components[0].arrays.m_aO = null));
    const r = run(api, e, "removeArrayItem", 0);
    expect(r.status).toBe("error");
    expect(r.message).toContain("could not be read back");
    expect(api.mutations).toEqual(["remove"]);
  });

  it("an engine that reorders or changes a kept member is an error", () => {
    for (const after of [(l: Box[]) => void l.reverse(), (l: Box[]) => void (l[0].fields.m_sTag = "other")]) {
      const e = entity(component([item("a"), item("b"), item("c")]));
      const r = run(editor(e, after), e, "removeArrayItem", 2);
      expect(r.status).toBe("error");
      expect(r.message).toContain("the members differ");
    }
  });

  it("compares the whole snapshot of a reloaded prefab: same, swapped, changed, unreadable", () => {
    const e = two();
    const written = run(editor(e), e, "addArrayItem", -1, "Item");
    const [a, b, added] = e.components[0].arrays.m_aO!;
    const reload = (members: Box[] | null) => rules.VerifySaved(entity(component(members)), "Comp", "m_aO", written);
    expect(reload([a, b, added])).toBe("");
    expect(reload([b, a, added])).toContain("the members differ");
    expect(reload([a, item("changed"), added])).toContain("the members differ");
    expect(reload([a, new Box("Item", { m_sTag: null }), added])).toContain("not every member could be read");
    expect(reload(null)).toBe("the array could not be read");
  });
});

describe("float compare", () => {
  it.each([
    [0, 0.0000001],
    [0, 0.0000005],
    [0.0000005, 0],
    [0, 1e-13],
    [1e-13, 2e-13],
    [3.142, 3.143],
  ])("%s is not %s", (wanted, got) => {
    expect(rules.SameFloat(wanted, got)).toBe(false);
  });

  it("VerifySaved compares retained values before rounding for display", () => {
    const reload = (wanted: string, got: string) => rules.VerifySaved(entity(new Box("Comp", { floats: got })), "Comp", "floats", { items: ["3.142"], m_aStored: [wanted] });
    expect(reload("3.14151", "3.14249")).toContain("read:");
    expect(reload("3.14159", "3.142")).toBe("");
  });

  it("zero is zero and 4 significant digits match", () => {
    expect(rules.SameFloat(0, 0)).toBe(true);
    expect(rules.SameFloat(3.14159265, 3.142)).toBe(true);
  });

  it("shows a tiny value with its exponent, never as 0", () => {
    expect(rules.EngineText(1e-13)).toMatch(/^1e-13$/);
    expect(rules.EngineText(-0.0000005)).toBe("-5e-7");
    expect(rules.EngineText(0)).toBe("0");
    expect(rules.EngineText(0.5)).toBe("0.5");
  });
});

describe("integer or bool array", () => {
  const holder = new Box("AR1_Holder");
  const element = (key: string) => rules.DeclaredElement(holder, key);
  const refusal = (key: string, text: string, isBool = false) => rules.IntegerItemRefusal(element(key), isBool, text, key);

  it("proves the declared element type of a script property and nothing else", () => {
    expect(element("m_aB")).toBe(rules.ELEMENT_BOOL);
    expect(element("m_aI")).toBe(rules.ELEMENT_INT);
    expect(element("m_aE")).toBe(rules.ELEMENT_UNKNOWN);
    expect(element("m_aNone")).toBe(rules.ELEMENT_UNKNOWN);
    expect(rules.DeclaredElement(new Box("NativeComponent"), "m_aI")).toBe(rules.ELEMENT_UNKNOWN);
  });

  it("a bool array takes 0 and 1, an int array any integer, an unknown one only 0 and 1", () => {
    expect(refusal("m_aB", "2")).toContain("is declared array<bool>");
    expect(refusal("m_aB", "1", true)).toBe("");
    expect(refusal("m_aI", "2")).toBe("");
    expect(refusal("m_aI", "1", true)).toContain("is declared array<int>");
    expect(refusal("m_aE", "2")).toContain("cannot tell a bool array from an int array for m_aE");
    expect(refusal("m_aE", "0")).toBe("");
  });
});

describe("unsupported types", () => {
  it.each(["VECTOR2_ARRAY", "SCALAR"])("names %s by its enum name", (type) => {
    expect(rules.TypeName(type)).toBe(type);
  });
});

const handler = (name: string) => readFileSync(new URL(`../../mod/Scripts/WorkbenchGame/EnfusionMCP/EMCP_WB_${name}.c`, import.meta.url), "utf8");
const prefab = enforceFunctions(handler("Prefabs"), ["SetTyped", "IsNumber"], { EnumNote: () => "", DataVarType: { INTEGER: "INTEGER" } });
const modify = enforceFunctions(handler("ModifyEntity"), ["IntegerRefusal", "BuildPathEntries"], {
  EMCP_WB_Prefabs: prefab, EMCP_WB_ArrayEdit: { ParsePath: () => false }, ContainerIdPathEntry: class {},
});

it("BuildPathEntries returns no entries on a refused path", () => {
  expect(modify.BuildPathEntries("a[]")).toBeNull();
});

it("empty digits cannot be a number", () => {
  const digits = enforceFunctions(source, ["IsDigits", "IsName"], {});
  expect(digits.IsDigits("", 0)).toBe(false);
  expect(digits.IsName("2bad")).toBe(false);
});

it("integer writes refuse unproven text without conversion or mutation", () => {
  for (const enums of [[], ["One"]]) {
    const writes: number[] = [];
    const cont = { GetDataVarType: () => "INTEGER", GetEnumValues: (_v: number, n: string[], v: number[]) => { n.push(...enums); if (enums.length) v.push(1); }, Set: (_k: string, v: number) => { writes.push(v); return true; } };
    for (const bad of ["", "abc"]) {
      expect(modify.IntegerRefusal(cont, 0, "key", bad)).toContain(`'${bad}'`);
      expect(prefab.SetTyped(cont, 0, "key", bad)).toContain(`'${bad}'`);
    }
    expect(writes).toEqual([]);
    for (const good of ["1", ...enums]) {
      expect(modify.IntegerRefusal(cont, 0, "key", good)).toBe("");
      expect(prefab.SetTyped(cont, 0, "key", good)).toBe("");
    }
    expect(writes).toEqual(enums.length ? [1, 1] : [1]);
  }
});

it("uses type reflection only to query the declared variable type", () => {
  const code = source.replace(/\/\/[^\n]*/g, "").replace(/static int DeclaredElement\([^]*?\n\t}/, "");
  expect(code).not.toMatch(/\btypename\b|\.ToType\(|\.GetVariableType\(/);
  expect(source).not.toContain("EnumToString");
});
