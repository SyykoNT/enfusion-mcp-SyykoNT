import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type {
  SearchEngine,
  MethodSearchResult,
  EnumSearchResult,
  PropertySearchResult,
} from "../index/search-engine.js";
import type { ClassInfo } from "../index/types.js";

interface InheritedContext {
  methods: MethodSearchResult[];
  properties: PropertySearchResult[];
  enums: EnumSearchResult[];
  parentClassNames: string[];
  totalAncestorCount: number;
}

function formatClassResult(cls: ClassInfo, verbose = true, inherited?: InheritedContext, siblingClassNames?: string[]): string {
  const lines: string[] = [];
  lines.push(`## ${cls.name}`);
  lines.push(`Source: ${cls.source === "enfusion" ? "Enfusion Engine" : "Arma Reforger"} API`);
  if (cls.group) lines.push(`Group: ${cls.group}`);
  if (cls.parents.length > 0) lines.push(`Inherits from: ${cls.parents.join(", ")}`);
  if (cls.children.length > 0) {
    const shown = cls.children.slice(0, 10);
    const suffix = cls.children.length > 10 ? ` ... and ${cls.children.length - 10} more` : "";
    lines.push(`Direct subclasses: ${shown.join(", ")}${suffix}`);
  }

  if (cls.brief) {
    lines.push("");
    lines.push(cls.brief);
  }

  if (verbose && cls.description && cls.description !== cls.brief) {
    lines.push("");
    lines.push(cls.description);
  }

  const enums = cls.enums || [];
  if (enums.length > 0) {
    lines.push("");
    lines.push(`### Enums (${enums.length})`);
    for (const e of enums) {
      const desc = e.description ? ` -- ${e.description}` : "";
      lines.push(`- **${e.name}**${desc}`);
      if (verbose && e.values.length > 0) {
        const shown = e.values.slice(0, 20);
        for (const v of shown) {
          const valStr = v.value ? ` = ${v.value}` : "";
          const valDesc = v.description ? ` -- ${v.description}` : "";
          lines.push(`  - ${v.name}${valStr}${valDesc}`);
        }
        if (e.values.length > 20) {
          lines.push(`  - ... and ${e.values.length - 20} more values`);
        }
      }
    }
  }

  const staticMethods = cls.staticMethods || [];
  if (staticMethods.length > 0) {
    const shown = verbose ? staticMethods : staticMethods.slice(0, 10);
    lines.push("");
    lines.push(`### Static Methods (${staticMethods.length})`);
    for (const m of shown) {
      const desc = m.description ? ` -- ${m.description}` : "";
      lines.push(`- ${m.signature}${desc}`);
    }
    if (!verbose && staticMethods.length > 10) {
      lines.push(`  ... and ${staticMethods.length - 10} more`);
    }
  }

  if (cls.methods.length > 0) {
    const shown = verbose ? cls.methods : cls.methods.slice(0, 10);
    lines.push("");
    lines.push(`### Public Methods (${cls.methods.length})`);
    for (const m of shown) {
      const desc = m.description ? ` -- ${m.description}` : "";
      lines.push(`- ${m.signature}${desc}`);
    }
    if (!verbose && cls.methods.length > 10) {
      lines.push(`  ... and ${cls.methods.length - 10} more`);
    }
  }

  if (verbose && cls.protectedMethods.length > 0) {
    lines.push("");
    lines.push(`### Protected Methods (${cls.protectedMethods.length})`);
    for (const m of cls.protectedMethods) {
      const desc = m.description ? ` -- ${m.description}` : "";
      lines.push(`- ${m.signature}${desc}`);
    }
  }

  const properties = cls.properties || [];
  if (properties.length > 0) {
    const shown = verbose ? properties : properties.slice(0, 10);
    lines.push("");
    lines.push(`### Properties (${properties.length})`);
    for (const p of shown) {
      const desc = p.description ? ` -- ${p.description}` : "";
      lines.push(`- ${p.type} **${p.name}**${desc}`);
    }
    if (!verbose && properties.length > 10) {
      lines.push(`  ... and ${properties.length - 10} more`);
    }
  }

  if (verbose) {
    const protectedProps = cls.protectedProperties || [];
    if (protectedProps.length > 0) {
      lines.push("");
      lines.push(`### Protected Properties (${protectedProps.length})`);
      for (const p of protectedProps) {
        const desc = p.description ? ` -- ${p.description}` : "";
        lines.push(`- ${p.type} **${p.name}**${desc}`);
      }
    }
  }

  if (verbose && inherited && inherited.methods.length + inherited.properties.length + inherited.enums.length > 0) {
    const shownCount = inherited.parentClassNames.length;
    const moreNote =
      inherited.totalAncestorCount > shownCount
        ? ` (showing ${shownCount} of ${inherited.totalAncestorCount} ancestor classes)`
        : "";
    lines.push("");
    lines.push(`### Inherited Members${moreNote}`);
    lines.push(`From: ${inherited.parentClassNames.join(", ")}`);

    const methodsByClass = new Map<string, MethodSearchResult[]>();
    for (const m of inherited.methods) {
      let arr = methodsByClass.get(m.className);
      if (!arr) {
        arr = [];
        methodsByClass.set(m.className, arr);
      }
      arr.push(m);
    }

    for (const parentName of inherited.parentClassNames) {
      const parentMethods = methodsByClass.get(parentName) || [];
      if (parentMethods.length === 0) continue;
      lines.push("");
      lines.push(`#### ${parentName}`);
      for (const m of parentMethods) {
        lines.push(`- ${m.method.signature}`);
      }
    }

    if (inherited.properties.length > 0) {
      lines.push("");
      lines.push(`#### Inherited Properties`);
      const shown = inherited.properties.slice(0, 20);
      for (const p of shown) {
        lines.push(`- ${p.property.type} **${p.property.name}** *(from ${p.className})*`);
      }
      if (inherited.properties.length > 20) {
        lines.push(`  ... and ${inherited.properties.length - 20} more`);
      }
    }

    if (inherited.enums.length > 0) {
      lines.push("");
      lines.push(`#### Inherited Enums`);
      for (const e of inherited.enums) {
        lines.push(`- **${e.enumInfo.name}** *(from ${e.className})*`);
      }
    }
  }

  if (verbose && siblingClassNames && siblingClassNames.length > 0) {
    lines.push("");
    lines.push(`### Related Classes in Group`);
    const shown = siblingClassNames.slice(0, 15);
    for (const name of shown) {
      lines.push(`- ${name}`);
    }
    if (siblingClassNames.length > 15) {
      lines.push(`  ... and ${siblingClassNames.length - 15} more`);
    }
  }

  if (cls.sourceFile) {
    lines.push("");
    lines.push(`Source file: ${cls.sourceFile}`);
  }
  if (cls.docsUrl) {
    lines.push(`Docs: ${cls.docsUrl}`);
  }

  return lines.join("\n");
}

type Mark = (name: string) => string;

function formatMethodResult(results: MethodSearchResult[], mark: Mark = () => ""): string {
  const lines: string[] = [];
  lines.push(`Found ${results.length} method match${results.length !== 1 ? "es" : ""}:\n`);

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    lines.push(`${i + 1}. ${r.className}.${r.method.signature}${mark(r.method.name)}`);
    if (r.method.description) {
      lines.push(`   ${r.method.description}`);
    }
    const sourceLabel = r.classSource === "enfusion" ? "Enfusion Engine" : "Arma Reforger";
    lines.push(`   Class: ${r.className} (${sourceLabel}${r.classGroup ? ` > ${r.classGroup}` : ""})`);
    lines.push("");
  }

  return lines.join("\n");
}

function formatEnumResult(results: EnumSearchResult[], mark: Mark = () => ""): string {
  const lines: string[] = [];
  lines.push(`Found ${results.length} enum match${results.length !== 1 ? "es" : ""}:\n`);

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const sourceLabel = r.classSource === "enfusion" ? "Enfusion Engine" : "Arma Reforger";
    const isEnumLike = r.enumInfo.description.startsWith("[Enum-like class]");
    const label = isEnumLike ? "enum-like class" : r.className ? `in ${r.className}` : `global enum, group ${r.classGroup}`;
    lines.push(`${i + 1}. **${r.enumInfo.name}** (${label})${mark(r.enumInfo.name)}`);
    if (r.enumInfo.description) {
      lines.push(`   ${r.enumInfo.description}`);
    }
    lines.push(`   Source: ${sourceLabel}${r.classGroup ? ` > ${r.classGroup}` : ""}`);
    if (r.enumInfo.values.length > 0) {
      lines.push(`   Values:`);
      const shown = r.enumInfo.values.slice(0, 20);
      for (const v of shown) {
        const valStr = v.value ? ` = ${v.value}` : "";
        const valDesc = v.description ? ` -- ${v.description}` : "";
        lines.push(`   - ${v.name}${valStr}${valDesc}`);
      }
      if (r.enumInfo.values.length > 20) {
        lines.push(`   - ... and ${r.enumInfo.values.length - 20} more values`);
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

export const MAX_TREE_CHILDREN = 20;

export function formatTreeNode(cls: ClassInfo | undefined, name: string, isTarget: boolean): string {
  if (!cls) return `${name} (?)${isTarget ? "  ◀ TARGET" : ""}`;

  const methodCount =
    (cls.methods?.length || 0) +
    (cls.protectedMethods?.length || 0) +
    (cls.staticMethods?.length || 0);
  const propCount =
    (cls.properties?.length || 0) +
    (cls.protectedProperties?.length || 0);
  const counts = `${methodCount}m, ${propCount}p`;
  let brief = "";
  if (cls.brief) {
    brief = cls.brief.length > 60 ? `: ${cls.brief.slice(0, 57)}...` : `: ${cls.brief}`;
  }
  const marker = isTarget ? "  ◀ TARGET" : "";
  return `${cls.name} (${counts})${brief}${marker}`;
}

export function formatClassTree(targetClass: ClassInfo, searchEngine: SearchEngine): string {
  const lines: string[] = [];
  lines.push(`Class Hierarchy: ${targetClass.name}`);
  lines.push("");

  const chain = searchEngine.getInheritanceChain(targetClass.name, targetClass.source);

  for (let i = 0; i < chain.length; i++) {
    const name = chain[i];
    const cls = searchEngine.getClass(name, targetClass.source);
    const isTarget = name === targetClass.name;
    const nodeText = formatTreeNode(cls, name, isTarget);
    if (i === 0) {
      lines.push(nodeText);
    } else {
      const indent = "    ".repeat(i - 1);
      lines.push(`${indent}└── ${nodeText}`);
    }
  }

  const children = targetClass.children || [];
  if (children.length > 0) {
    const depth = chain.length - 1;
    const indent = "    ".repeat(depth);
    const shown = children.slice(0, MAX_TREE_CHILDREN);
    for (let i = 0; i < shown.length; i++) {
      const childName = shown[i];
      const childCls = searchEngine.getClass(childName, targetClass.source);
      const isLast = i === shown.length - 1 && children.length <= MAX_TREE_CHILDREN;
      const connector = isLast ? "└── " : "├── ";
      lines.push(`${indent}${connector}${formatTreeNode(childCls, childName, false)}`);
    }
    if (children.length > MAX_TREE_CHILDREN) {
      lines.push(`${indent}└── ... and ${children.length - MAX_TREE_CHILDREN} more`);
    }
  }

  if (targetClass.parents.length > 1) {
    const secondary = targetClass.parents.slice(1);
    lines.push("");
    lines.push(`Also inherits from: ${secondary.join(", ")}`);
  }

  lines.push("");
  const sourceLabel = targetClass.source === "enfusion" ? "Enfusion Engine" : "Arma Reforger";
  lines.push(`Source: ${sourceLabel} API`);
  if (targetClass.docsUrl) {
    lines.push(`Docs: ${targetClass.docsUrl}`);
  }

  return lines.join("\n");
}

function formatPropertyResult(results: PropertySearchResult[], mark: Mark = () => ""): string {
  const lines: string[] = [];
  lines.push(`Found ${results.length} property match${results.length !== 1 ? "es" : ""}:\n`);

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const sourceLabel = r.classSource === "enfusion" ? "Enfusion Engine" : "Arma Reforger";
    lines.push(`${i + 1}. ${r.className}.${r.property.name} : ${r.property.type}${mark(r.property.name)}`);
    if (r.property.description) {
      lines.push(`   ${r.property.description}`);
    }
    lines.push(`   Class: ${r.className} (${sourceLabel}${r.classGroup ? ` > ${r.classGroup}` : ""})`);
    lines.push("");
  }

  return lines.join("\n");
}

export function registerApiSearch(server: McpServer, searchEngine: SearchEngine): void {
  server.registerTool(
    "api_search",
    {
      description:
        "Search the Enfusion / Arma Reforger script API by class name, method name, or keyword. Results automatically include inherited methods from parent classes, detect enum-like constant classes (use type: 'enum'), and show related sibling classes from the same API group. Use format: 'tree' with class searches to visualize the full inheritance hierarchy as an ASCII tree. For component-specific searches (finding what to attach to entities), use the component_search tool for more targeted filtering by category and event handlers.",
      inputSchema: {
        query: z
          .string()
          .max(512)
          .describe("Class name, method name, Class.Method, or keyword to search for; hits whose name is not the query are marked (inexact)"),
        type: z
          .enum(["class", "method", "enum", "property", "any"])
          .default("any")
          .describe("Narrow search to classes, methods, enums, or properties"),
        source: z
          .enum(["enfusion", "arma", "all"])
          .default("all")
          .describe("Search enfusion engine API, arma reforger API, or both"),
        limit: z
          .number()
          .min(1)
          .max(50)
          .default(10)
          .describe("Maximum results to return"),
        format: z
          .enum(["detailed", "tree"])
          .default("detailed")
          .describe("Output format: 'detailed' (default markdown) or 'tree' (ASCII inheritance tree, class searches only)"),
      },
    },
    async ({ query: raw, type, source, limit, format }) => {
      const query = raw.trim();
      if (!query) return { content: [{ type: "text", text: "query is empty: give a class, method, enum or property name, or Class.Method." }], isError: true };
      const exact = (name: string) => name.toLowerCase() === query.toLowerCase();
      const mark: Mark = (name) => (exact(name) ? "" : " (inexact)");
      const markClass = (t: string, name: string) => t.replace(/^## .*/, (h) => h + mark(name));
      const names: string[] = [];

      const dotted = type === "any" || type === "method" ? /^(\w+)\.(~?\w+)$/.exec(query) : null;
      if (dotted) {
        const cls = searchEngine.getClass(dotted[1]);
        const chain = !cls ? [] : (source === "all" ? ["arma", "enfusion"] as const : [source])
          .flatMap((s) => searchEngine.getInheritanceChain(cls.name, s).reverse().map((n) => n.toLowerCase()));
        const own = searchEngine.searchMethods(dotted[2], source, 100_000)
          .filter((r) => r.method.name.toLowerCase() === dotted[2].toLowerCase() && chain.includes(r.className.toLowerCase()))
          .sort((a, b) => chain.indexOf(a.className.toLowerCase()) - chain.indexOf(b.className.toLowerCase()))
          .slice(0, limit);
        const text = !cls ? `No class ${dotted[1]}. Search "${dotted[1]}" with type class for near names.`
          : own.length ? formatMethodResult(own)
          : `Method ${dotted[2]} is not in the indexed inheritance chain of class ${cls.name}; the index can lack a parent. Search "${dotted[2]}" alone for every class.`;
        return { content: [{ type: "text", text }] };
      }

      let text: string;

      if (type === "class") {
        const results = searchEngine.searchClasses(query, source, limit);
        if (results.length === 0) {
          text = `No classes found matching "${query}".`;
        } else if (format === "tree") {
          names.push(results[0].name);
          text = formatClassTree(results[0], searchEngine).replace(/^Class Hierarchy: .*/, (h) => h + mark(results[0].name));
          if (results.length > 1) {
            const others = results.slice(1, 5).map((c) => `- ${c.name}${mark(c.name)}`).join("\n");
            text += `\n\n---\nOther matches:\n${others}`;
            if (results.length > 5) {
              text += `\n... and ${results.length - 5} more`;
            }
          }
        } else {
          const full = (cls: (typeof results)[number]) => {
            let inheritedCtx: InheritedContext | undefined;
            if (cls.parents.length > 0) {
              const chain = searchEngine.getInheritanceChain(cls.name, cls.source);
              const inherited = searchEngine.getInheritedMembersLimited(cls.name, 3, cls.source);
              inheritedCtx = { ...inherited, totalAncestorCount: chain.length - 1 };
            }
            let siblings: string[] | undefined;
            if (cls.group) {
              const group = searchEngine.getGroup(cls.group);
              if (group) {
                siblings = group.classes.filter((name) => name !== cls.name);
              }
            }
            return markClass(formatClassResult(cls, true, inheritedCtx, siblings), cls.name);
          };
          names.push(...results.map((c) => c.name));
          text = results.length === 1 ? full(results[0])
            : results.map((cls) => (exact(cls.name) ? full(cls) : markClass(formatClassResult(cls, false), cls.name))).join("\n\n---\n\n");
        }
      } else if (type === "method") {
        const results = searchEngine.searchMethods(query, source, limit);
        if (results.length === 0) {
          text = `No methods found matching "${query}".`;
        } else {
          names.push(...results.map((r) => r.method.name));
          text = formatMethodResult(results, mark);
        }
      } else if (type === "enum") {
        const results = searchEngine.searchEnums(query, source, limit);
        if (results.length === 0) {
          text = `No enums found matching "${query}".`;
        } else {
          names.push(...results.map((r) => r.enumInfo.name));
          text = formatEnumResult(results, mark);
        }
      } else if (type === "property") {
        const results = searchEngine.searchProperties(query, source, limit);
        if (results.length === 0) {
          text = `No properties found matching "${query}".`;
        } else {
          names.push(...results.map((r) => r.property.name));
          text = formatPropertyResult(results, mark);
        }
      } else {
        const results = searchEngine.searchAny(query, source, limit);
        if (results.length === 0) {
          text = `No results found for "${query}".`;
        } else if (format === "tree" && results[0].type === "class" && results[0].classInfo) {
          names.push(results[0].classInfo.name);
          text = formatClassTree(results[0].classInfo, searchEngine).replace(/^Class Hierarchy: .*/, (h) => h + mark(results[0].classInfo!.name));
          if (results.length > 1) {
            const others = results.slice(1, 5).map((r) => {
              if (r.type === "class" && r.classInfo) return `- ${r.classInfo.name} (class)${mark(r.classInfo.name)}`;
              if (r.type === "method" && r.methodResult) return `- ${r.methodResult.className}.${r.methodResult.method.name} (method)${mark(r.methodResult.method.name)}`;
              if (r.type === "enum" && r.enumResult) return `- ${r.enumResult.enumInfo.name} (enum)${mark(r.enumResult.enumInfo.name)}`;
              if (r.type === "property" && r.propertyResult) return `- ${r.propertyResult.className}.${r.propertyResult.property.name} (property)${mark(r.propertyResult.property.name)}`;
              return "";
            }).filter(Boolean).join("\n");
            if (others) {
              text += `\n\n---\nOther matches:\n${others}`;
              if (results.length > 5) {
                text += `\n... and ${results.length - 5} more`;
              }
            }
          }
        } else {
          const parts: string[] = [];
          for (const r of results) {
            if (r.type === "class" && r.classInfo) {
              const verbose = results.length === 1 || exact(r.classInfo.name);
              let inheritedCtx: InheritedContext | undefined;
              if (verbose && r.classInfo.parents.length > 0) {
                const chain = searchEngine.getInheritanceChain(r.classInfo.name, r.classInfo.source);
                const inherited = searchEngine.getInheritedMembersLimited(r.classInfo.name, 3, r.classInfo.source);
                inheritedCtx = { ...inherited, totalAncestorCount: chain.length - 1 };
              }
              let siblings: string[] | undefined;
              if (verbose && r.classInfo.group) {
                const group = searchEngine.getGroup(r.classInfo.group);
                if (group) {
                  siblings = group.classes.filter((name) => name !== r.classInfo!.name);
                }
              }
              names.push(r.classInfo.name);
              parts.push(markClass(formatClassResult(r.classInfo, verbose, inheritedCtx, siblings), r.classInfo.name));
            } else if (r.type === "method" && r.methodResult) {
              const mr = r.methodResult;
              const sourceLabel = mr.classSource === "enfusion" ? "Enfusion" : "Arma Reforger";
              names.push(mr.method.name);
              parts.push(
                `**Method:** ${mr.className}.${mr.method.signature}${mark(mr.method.name)}\n${mr.method.description || ""}\n(${sourceLabel}${mr.classGroup ? ` > ${mr.classGroup}` : ""})`
              );
            } else if (r.type === "enum" && r.enumResult) {
              const er = r.enumResult;
              const sourceLabel = er.classSource === "enfusion" ? "Enfusion" : "Arma Reforger";
              const valList = er.enumInfo.values.slice(0, 5).map((v) => v.name).join(", ");
              const suffix = er.enumInfo.values.length > 5 ? ", ..." : "";
              names.push(er.enumInfo.name);
              parts.push(
                `**Enum:** ${er.className ? er.className + "." : ""}${er.enumInfo.name} { ${valList}${suffix} }${mark(er.enumInfo.name)}\n${er.enumInfo.description || ""}\n(${sourceLabel}${er.classGroup ? ` > ${er.classGroup}` : ""})`
              );
            } else if (r.type === "property" && r.propertyResult) {
              const pr = r.propertyResult;
              const sourceLabel = pr.classSource === "enfusion" ? "Enfusion" : "Arma Reforger";
              names.push(pr.property.name);
              parts.push(
                `**Property:** ${pr.className}.${pr.property.name} : ${pr.property.type}${mark(pr.property.name)}\n${pr.property.description || ""}\n(${sourceLabel}${pr.classGroup ? ` > ${pr.classGroup}` : ""})`
              );
            }
          }
          text = parts.join("\n\n---\n\n");
        }
      }

      if (names.length && !names.some(exact)) text = `No exact match for "${query}"; every hit below only contains or resembles it.\n\n${text}`;
      return { content: [{ type: "text", text }] };
    }
  );
}
