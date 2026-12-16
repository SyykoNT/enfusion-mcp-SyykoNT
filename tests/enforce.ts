type Fn = (...args: any[]) => any;

const method = (proto: object, name: string, fn: Fn) => {
  if (!(name in proto)) Object.defineProperty(proto, name, { value: fn, enumerable: false, writable: true, configurable: true });
};

export function enforceTypes(types: Record<string, unknown> = {}) {
  const a = Array.prototype as any;
  method(a, "Count", function (this: unknown[]) { return this.length; });
  method(a, "Insert", function (this: unknown[], v: unknown) { this.push(v); });
  method(a, "InsertAt", function (this: unknown[], v: unknown, i: number) { this.splice(i, 0, v); });
  method(a, "RemoveOrdered", function (this: unknown[], i: number) { this.splice(i, 1); });
  method(a, "Clear", function (this: unknown[]) { this.length = 0; });
  method(a, "Copy", function (this: unknown[], from: unknown[]) { this.splice(0, this.length, ...from); });
  method(a, "Type", function (this: { element?: string }) { return `array<${this.element}>`; });
  method(a, "Find", function (this: unknown[], value: unknown) { return this.indexOf(value); });
  method(a, "Contains", function (this: unknown[], value: unknown) { return this.includes(value); });
  const s = String.prototype as any;
  method(s, "Length", function (this: string) { return this.length; });
  method(s, "IsDigitAt", function (this: string, i: number) { return /^[0-9]$/.test(this.charAt(i)); });
  method(s, "ToInt", function (this: string) {
    if (!/^-?[0-9]+$/.test(String(this))) throw new Error("non-integer ToInt input");
    return Number(this) | 0;
  });
  method(s, "Get", function (this: string, i: number) { return this.charAt(i); });
  method(s, "Contains", function (this: string, x: string) { return this.includes(x); });
  method(s, "StartsWith", function (this: string, x: string) { return this.startsWith(x); });
  method(s, "EndsWith", function (this: string, x: string) { return this.endsWith(x); });
  method(s, "Substring", function (this: string, from: number, length: number) { return this.substr(from, length); });
  Object.defineProperty(s, "ToType", { value: function (this: string) { return types[String(this)]; }, enumerable: false, configurable: true });
  method(Number.prototype, "ToString", function (this: number, _width?: number, decimals?: number) { return decimals === undefined ? String(Number(this)) : this.toFixed(decimals); });
  method(Boolean.prototype, "ToString", function (this: boolean) { return this.valueOf() ? "1" : "0"; });
}

const TYPES = "ResourceName|vector|string|int|bool|float|typename|DataVarType|BaseContainerList|BaseContainer|IEntitySource|IEntityComponentSource|EMCP_WB_ArrayTarget|ContainerIdPathEntry";

function translate(body: string): string {
  const code = (text: string) =>
    text
      .replace(/\barray<(?:ref )?([\w ]+)>\s+(\w+)\s*=\s*\{([^{}]*)\};/g, 'let $2 = Object.defineProperty([$3], "element", { value: "$1" });')
      .replace(new RegExp(`\\b(?:ref\\s+)?(?:${TYPES})\\s+([a-z]\\w*)(?=\\s*[=;:])`, "g"), "let $1")
      .replace(/\bToNumber\(([\w\[\]]+), (\w+)\)/g, "ToNumber($1, v => { $2 = v; })")
      .replace(/foreach \(let (\w+) : ([\w.]+)\)/g, "for (let $1 of $2)");
  const parts = body.split(/("(?:\\.|[^"\\])*"|\/\/[^\n]*)/);
  const marked = parts.map((p, i) => (i % 2 ? (p.startsWith("//") ? "" : `\u0001${(i - 1) / 2}\u0001`) : p)).join("");
  return code(marked).replace(/\u0001(\d+)\u0001/g, (_m, n) => parts[Number(n) * 2 + 1]);
}

export function enforceFunctions(source: string, names: string[], stubs: Record<string, unknown>): Record<string, any> {
  const src = source.replace(/\r\n/g, "\n");
  const consts = [...src.matchAll(/^\tstatic const int (\w+) = (\d+);/gm)].map((m) => `const ${m[1]} = ${m[2]};`);
  const functions = names.map((name) => {
    const head = new RegExp(`^\\tstatic [^\\n(=]*?\\b${name}\\(([^\\n]*)\\)\\n\\t\\{\\n`, "m").exec(src);
    if (!head) throw new Error(`no static function ${name}`);
    const from = head.index + head[0].length;
    const body = src.slice(from, src.indexOf("\n\t}\n", from));
    const params = head[1] ? head[1].split(",").map((p) => p.trim().split(" ").pop()) : [];
    return `function ${name}(${params.join(", ")}) {\n${translate(body)}\n}`;
  });
  const keys = Object.keys(stubs);
  const make = new Function(...keys, `${consts.join("\n")}\n${functions.join("\n")}\nreturn { ${[...names, ...consts.map((c) => c.split(" ")[1])].join(", ")} };`);
  return make(...keys.map((k) => stubs[k]));
}
