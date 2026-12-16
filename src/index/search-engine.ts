import { loadIndex } from "./loader.js";
import type { ClassInfo, MethodInfo, EnumInfo, PropertyInfo, WikiPage, GroupInfo } from "./types.js";
import { nameScore, fuzzyNameScore, trigramSimilarity } from "../utils/fuzzy.js";

const normTitle = (t: string) => t.toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim().replace(/^arma reforger:\s*/, "");

function urlTitle(url: string): string {
  const u = url.replace(/#.*$/, "").replace(/\/+$/, "");
  const raw = u.match(/[?&]title=([^&]+)/)?.[1] ?? u.split("/wiki/").pop() ?? u;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface MethodSearchResult {
  className: string;
  classSource: "enfusion" | "arma";
  classGroup: string;
  method: MethodInfo;
}

export interface EnumSearchResult {
  className: string;
  classSource: "enfusion" | "arma";
  classGroup: string;
  enumInfo: EnumInfo;
}

export interface PropertySearchResult {
  className: string;
  classSource: "enfusion" | "arma";
  classGroup: string;
  property: PropertyInfo;
}

export interface SearchResult {
  type: "class" | "method" | "enum" | "property";
  score: number;
  classInfo?: ClassInfo;
  methodResult?: MethodSearchResult;
  enumResult?: EnumSearchResult;
  propertyResult?: PropertySearchResult;
}

export interface ComponentSearchResult {
  component: ClassInfo;
  categories: string[];
  eventHandlers: string[];
  score: number;
}

export class SearchEngine {
  private classByName: Map<string, ClassInfo> = new Map();
  private classBySource: Map<string, ClassInfo> = new Map();
  private classNames: string[] = [];
  private methodIndex: Map<string, MethodSearchResult[]> = new Map();
  private enumIndex: Map<string, EnumSearchResult[]> = new Map();
  private propertyIndex: Map<string, PropertySearchResult[]> = new Map();
  private wikiPages: WikiPage[] = [];
  private wikiPageByTitle: Map<string, WikiPage> = new Map();
  private wikiPageByNormTitle: Map<string, WikiPage> = new Map();
  private groups: GroupInfo[] = [];
  private componentIndex: ClassInfo[] = [];
  private loaded = false;

  constructor(private dataDir: string) {}

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    this.load();
  }

  private load(): void {
    const data = loadIndex(this.dataDir);
    this.wikiPages = data.wikiPages;
    for (const page of this.wikiPages) {
      this.wikiPageByTitle.set(page.title.toLowerCase(), page);
      this.wikiPageByNormTitle.set(normTitle(page.title), page);
    }
    this.groups = data.groups;

    const allClasses = [...data.enfusionClasses, ...data.armaClasses];

    for (const cls of allClasses) {
      const key = cls.name.toLowerCase();
      this.classByName.set(key, cls);
      this.classBySource.set(`${cls.source}:${key}`, cls);
      this.classNames.push(cls.name);

      const allMethods = [
        ...(cls.methods || []),
        ...(cls.protectedMethods || []),
        ...(cls.staticMethods || []),
      ];
      for (const method of allMethods) {
        const methodKey = method.name.toLowerCase();
        let entries = this.methodIndex.get(methodKey);
        if (!entries) {
          entries = [];
          this.methodIndex.set(methodKey, entries);
        }
        entries.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          method,
        });
      }

      for (const enumInfo of cls.enums || []) {
        const enumKey = enumInfo.name.toLowerCase();
        let entries = this.enumIndex.get(enumKey);
        if (!entries) {
          entries = [];
          this.enumIndex.set(enumKey, entries);
        }
        entries.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          enumInfo,
        });

        for (const val of enumInfo.values) {
          const valKey = val.name.toLowerCase();
          let valEntries = this.enumIndex.get(valKey);
          if (!valEntries) {
            valEntries = [];
            this.enumIndex.set(valKey, valEntries);
          }
          if (!valEntries.some((e) => e.enumInfo.name === enumInfo.name && e.className === cls.name)) {
            valEntries.push({
              className: cls.name,
              classSource: cls.source,
              classGroup: cls.group,
              enumInfo,
            });
          }
        }
      }

      for (const prop of [...(cls.properties || []), ...(cls.protectedProperties || [])]) {
        const propKey = prop.name.toLowerCase();
        let entries = this.propertyIndex.get(propKey);
        if (!entries) {
          entries = [];
          this.propertyIndex.set(propKey, entries);
        }
        entries.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          property: prop,
        });
      }
    }

    for (const group of this.groups) {
      for (const enumInfo of group.enums || []) {
        const entry: EnumSearchResult = {
          className: "",
          classSource: group.source ?? "enfusion",
          classGroup: group.name,
          enumInfo,
        };
        for (const key of [enumInfo.name, ...enumInfo.values.map((v) => v.name)]) {
          const k = key.toLowerCase();
          let entries = this.enumIndex.get(k);
          if (!entries) {
            entries = [];
            this.enumIndex.set(k, entries);
          }
          if (!entries.includes(entry)) entries.push(entry);
        }
      }
    }

    for (const cls of allClasses) {
      const methodCount =
        (cls.methods?.length || 0) +
        (cls.protectedMethods?.length || 0) +
        (cls.staticMethods?.length || 0);
      const allProps = [...(cls.properties || []), ...(cls.protectedProperties || [])];
      if (methodCount > 0 || allProps.length < 4) continue;

      const syntheticEnum: EnumInfo = {
        name: cls.name,
        description: `[Enum-like class] ${cls.brief || "Static constant values"}`,
        values: allProps.map((p) => ({
          name: p.name,
          value: "",
          description: p.type,
        })),
      };

      const enumEntry: EnumSearchResult = {
        className: cls.name,
        classSource: cls.source,
        classGroup: cls.group,
        enumInfo: syntheticEnum,
      };

      const classKey = cls.name.toLowerCase();
      let entries = this.enumIndex.get(classKey);
      if (!entries) {
        entries = [];
        this.enumIndex.set(classKey, entries);
      }
      entries.push(enumEntry);

      for (const prop of allProps) {
        const valKey = prop.name.toLowerCase();
        let valEntries = this.enumIndex.get(valKey);
        if (!valEntries) {
          valEntries = [];
          this.enumIndex.set(valKey, valEntries);
        }
        if (!valEntries.some((e) => e.enumInfo.name === syntheticEnum.name && e.className === cls.name)) {
          valEntries.push(enumEntry);
        }
      }
    }

    const componentKeys = new Set<string>();

    for (const baseName of ["ScriptComponent", "GenericComponent", "GameComponent", "ScriptGameComponent"]) {
      if (this.classByName.has(baseName.toLowerCase())) {
        const tree = this.getClassTree(baseName);
        for (const name of tree.descendants) {
          const key = name.toLowerCase();
          if (!componentKeys.has(key)) {
            componentKeys.add(key);
            const cls = this.classByName.get(key);
            if (cls) this.componentIndex.push(cls);
          }
        }
      }
    }

    for (const cls of allClasses) {
      if (cls.name.endsWith("Component") && !cls.name.endsWith("ComponentClass")) {
        const ancestors = this.getClassTree(cls.name).ancestors;
        if (ancestors.length && !ancestors.some((a) => a.endsWith("Component"))) continue;
        const key = cls.name.toLowerCase();
        if (!componentKeys.has(key)) {
          componentKeys.add(key);
          this.componentIndex.push(cls);
        }
      }
    }

    this.loaded = true;
  }

  getClass(name: string, source?: "enfusion" | "arma"): ClassInfo | undefined {
    this.ensureLoaded();
    return this.classBySource.get(`${source}:${name.toLowerCase()}`) ?? this.classByName.get(name.toLowerCase());
  }

  private classesOf(source: "enfusion" | "arma" | "all"): ClassInfo[] {
    return source === "all" ? [...this.classByName.values()] : [...this.classBySource.values()].filter((c) => c.source === source);
  }

  searchClasses(
    query: string,
    source: "enfusion" | "arma" | "all" = "all",
    limit = 10
  ): ClassInfo[] {
    this.ensureLoaded();
    const q = query.toLowerCase();
    const results: Array<{ cls: ClassInfo; score: number }> = [];

    for (const cls of this.classesOf(source)) {

      const score = this.scoreClass(cls, q);
      if (score > 0) {
        results.push({ cls, score });
      }
    }

    if (results.length < 3) {
      const seen = new Set(results.map((r) => r.cls.name));
      for (const cls of this.classesOf(source)) {
        if (seen.has(cls.name)) continue;

        const score = fuzzyNameScore(cls.name.toLowerCase(), q);
        if (score > 0) {
          results.push({ cls, score });
        }
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit).map((r) => r.cls);
  }

  searchMethods(
    query: string,
    source: "enfusion" | "arma" | "all" = "all",
    limit = 10
  ): MethodSearchResult[] {
    this.ensureLoaded();
    const q = query.toLowerCase();
    const results: Array<{ result: MethodSearchResult; score: number }> = [];

    for (const [methodName, entries] of this.methodIndex) {
      const score = nameScore(methodName, q);
      if (score > 0) {
        for (const entry of entries) {
          if (source !== "all" && entry.classSource !== source) continue;
          results.push({ result: entry, score });
        }
      }
    }

    if (results.length < 3) {
      const seen = new Set(results.map((r) => r.result.method.name.toLowerCase()));
      for (const [methodName, entries] of this.methodIndex) {
        if (seen.has(methodName)) continue;
        const score = fuzzyNameScore(methodName, q);
        if (score > 0) {
          for (const entry of entries) {
            if (source !== "all" && entry.classSource !== source) continue;
            results.push({ result: entry, score });
          }
        }
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit).map((r) => r.result);
  }

  searchEnums(
    query: string,
    source: "enfusion" | "arma" | "all" = "all",
    limit = 10
  ): EnumSearchResult[] {
    this.ensureLoaded();
    const q = query.toLowerCase();
    const results: Array<{ result: EnumSearchResult; score: number }> = [];
    const seen = new Set<string>();

    for (const [enumKey, entries] of this.enumIndex) {
      const score = nameScore(enumKey, q);
      if (score > 0) {
        for (const entry of entries) {
          if (source !== "all" && entry.classSource !== source) continue;
          const dedup = `${entry.className}::${entry.enumInfo.name}`;
          if (seen.has(dedup)) continue;
          seen.add(dedup);
          results.push({ result: entry, score });
        }
      }
    }

    if (results.length < 3) {
      for (const [enumKey, entries] of this.enumIndex) {
        const dedup = entries.map((e) => `${e.className}::${e.enumInfo.name}`);
        if (dedup.every((d) => seen.has(d))) continue;
        const score = fuzzyNameScore(enumKey, q);
        if (score > 0) {
          for (const entry of entries) {
            if (source !== "all" && entry.classSource !== source) continue;
            const dedupKey = `${entry.className}::${entry.enumInfo.name}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            results.push({ result: entry, score });
          }
        }
      }
    }

    const exact = (r: { result: EnumSearchResult }) => Number(r.result.enumInfo.name.toLowerCase() === q);
    results.sort((a, b) => exact(b) - exact(a) || b.score - a.score);
    return results.slice(0, limit).map((r) => r.result);
  }

  searchProperties(
    query: string,
    source: "enfusion" | "arma" | "all" = "all",
    limit = 10
  ): PropertySearchResult[] {
    this.ensureLoaded();
    const q = query.toLowerCase();
    const results: Array<{ result: PropertySearchResult; score: number }> = [];

    for (const [propName, entries] of this.propertyIndex) {
      const score = nameScore(propName, q);
      if (score > 0) {
        for (const entry of entries) {
          if (source !== "all" && entry.classSource !== source) continue;
          results.push({ result: entry, score });
        }
      }
    }

    if (results.length < 3) {
      const seen = new Set(results.map((r) => `${r.result.className}::${r.result.property.name}`));
      for (const [propName, entries] of this.propertyIndex) {
        const score = fuzzyNameScore(propName, q);
        if (score > 0) {
          for (const entry of entries) {
            if (source !== "all" && entry.classSource !== source) continue;
            const dedupKey = `${entry.className}::${entry.property.name}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            results.push({ result: entry, score });
          }
        }
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit).map((r) => r.result);
  }

  searchAny(
    query: string,
    source: "enfusion" | "arma" | "all" = "all",
    limit = 10
  ): SearchResult[] {
    this.ensureLoaded();
    const q = query.toLowerCase();
    const combined: SearchResult[] = [];

    for (const cls of this.classesOf(source)) {
      const score = nameScore(cls.name.toLowerCase(), q);
      if (score > 0) combined.push({ type: "class", score, classInfo: cls });
    }

    for (const [methodName, entries] of this.methodIndex) {
      const score = nameScore(methodName, q);
      if (score <= 0) continue;
      for (const entry of entries) {
        if (source !== "all" && entry.classSource !== source) continue;
        combined.push({ type: "method", score, methodResult: entry });
      }
    }

    const seenEnums = new Set<string>();
    for (const [enumKey, entries] of this.enumIndex) {
      const score = nameScore(enumKey, q);
      if (score <= 0) continue;
      for (const entry of entries) {
        if (source !== "all" && entry.classSource !== source) continue;
        const dedup = `${entry.className}::${entry.enumInfo.name}`;
        if (seenEnums.has(dedup)) continue;
        seenEnums.add(dedup);
        combined.push({ type: "enum", score, enumResult: entry });
      }
    }

    for (const [propName, entries] of this.propertyIndex) {
      const score = nameScore(propName, q);
      if (score <= 0) continue;
      for (const entry of entries) {
        if (source !== "all" && entry.classSource !== source) continue;
        combined.push({ type: "property", score, propertyResult: entry });
      }
    }

    if (combined.length < 3) {
      const seenClasses = new Set(
        combined.filter((r) => r.type === "class" && r.classInfo).map((r) => r.classInfo!.name)
      );
      for (const cls of this.classesOf(source)) {
        if (seenClasses.has(cls.name)) continue;
        const score = fuzzyNameScore(cls.name.toLowerCase(), q);
        if (score > 0) combined.push({ type: "class", score, classInfo: cls });
      }

      const seenMethods = new Set(
        combined.filter((r) => r.type === "method" && r.methodResult).map((r) => r.methodResult!.method.name.toLowerCase())
      );
      for (const [methodName, entries] of this.methodIndex) {
        if (seenMethods.has(methodName)) continue;
        const score = fuzzyNameScore(methodName, q);
        if (score <= 0) continue;
        for (const entry of entries) {
          if (source !== "all" && entry.classSource !== source) continue;
          combined.push({ type: "method", score, methodResult: entry });
        }
      }
    }

    const shown = (r: SearchResult) => (r.classInfo?.name ?? r.methodResult?.method.name ?? r.enumResult?.enumInfo.name ?? r.propertyResult?.property.name ?? "").toLowerCase();
    combined.sort((a, b) => Number(shown(b) === q) - Number(shown(a) === q) || b.score - a.score);
    return combined.slice(0, limit);
  }

  searchWiki(query: string, limit = 5): WikiPage[] {
    this.ensureLoaded();
    const tokens = query.toLowerCase().split(/\s+/);
    const results: Array<{ page: WikiPage; score: number }> = [];

    for (const page of this.wikiPages) {
      const titleLower = page.title.toLowerCase();
      const contentLower = page.content.toLowerCase();
      let score = 0;

      for (const token of tokens) {
        if (titleLower.includes(token)) score += 10;
        if (contentLower.includes(token)) score += 1;
      }

      if (score > 0) {
        results.push({ page, score });
      }
    }

    results.sort((a, b) => b.score - a.score);
    return results.slice(0, limit).map((r) => r.page);
  }

  getWikiPage(title: string): WikiPage | undefined {
    return this.findWikiPage({ title });
  }

  findWikiPage({ title, url }: { title?: string; url?: string }): WikiPage | undefined {
    this.ensureLoaded();
    if (title) return this.wikiPageByTitle.get(title.toLowerCase()) ?? this.wikiPageByNormTitle.get(normTitle(title));
    return url ? this.wikiPageByNormTitle.get(normTitle(urlTitle(url))) : undefined;
  }

  suggestWiki(query: string, n = 5): string[] {
    this.ensureLoaded();
    const q = normTitle(query);
    const words = new Set(q.split(" "));
    const ranked = this.wikiPages
      .map((p) => {
        const t = normTitle(p.title), sim = trigramSimilarity(q, t);
        const tier = t.includes(q) ? 3 : t.split(" ").some((w) => words.has(w)) ? 2 : sim > 0.3 ? 1 : 0;
        return { title: p.title, tier, sim };
      })
      .filter((r) => r.tier > 0)
      .sort((a, b) => b.tier - a.tier || b.sim - a.sim)
      .map((r) => r.title);
    return [...new Set([...ranked, ...this.searchWiki(query, n).map((p) => p.title)])].slice(0, n);
  }

  getGroups(): GroupInfo[] {
    this.ensureLoaded();
    return this.groups;
  }

  getGroup(name: string): GroupInfo | undefined {
    this.ensureLoaded();
    return this.groups.find((g) => g.name.toLowerCase() === name.toLowerCase());
  }

  getAllClassNames(): string[] {
    this.ensureLoaded();
    return this.classNames;
  }

  getClassTree(name: string): { ancestors: string[]; descendants: string[] } {
    this.ensureLoaded();
    const ancestors: string[] = [];
    const descendants: string[] = [];

    const visited = new Set<string>();
    const walkUp = (className: string) => {
      const cls = this.getClass(className);
      if (!cls) return;
      for (const parent of cls.parents) {
        if (visited.has(parent.toLowerCase())) continue;
        visited.add(parent.toLowerCase());
        ancestors.push(parent);
        walkUp(parent);
      }
    };
    walkUp(name);

    visited.clear();
    const walkDown = (className: string) => {
      const cls = this.getClass(className);
      if (!cls) return;
      for (const child of cls.children) {
        if (visited.has(child.toLowerCase())) continue;
        visited.add(child.toLowerCase());
        descendants.push(child);
        walkDown(child);
      }
    };
    walkDown(name);

    return { ancestors, descendants };
  }

  getInheritanceChain(name: string, source?: "enfusion" | "arma"): string[] {
    this.ensureLoaded();
    const chain: string[] = [name];
    const visited = new Set<string>([name.toLowerCase()]);
    let current = name;

    while (true) {
      const cls = this.getClass(current, source);
      if (!cls || cls.parents.length === 0) break;
      const parent = cls.parents[0];
      if (visited.has(parent.toLowerCase())) break;
      visited.add(parent.toLowerCase());
      chain.unshift(parent);
      current = parent;
    }

    return chain;
  }

  getInheritedMembers(name: string): {
    methods: MethodSearchResult[];
    properties: PropertySearchResult[];
    enums: EnumSearchResult[];
  } {
    this.ensureLoaded();
    const methods: MethodSearchResult[] = [];
    const properties: PropertySearchResult[] = [];
    const enums: EnumSearchResult[] = [];
    const seenMethods = new Set<string>();
    const seenProps = new Set<string>();
    const seenEnums = new Set<string>();

    const chain = this.getInheritanceChain(name);
    const ancestors = chain.slice(0, -1).reverse();
    for (const ancestorName of ancestors) {
      const cls = this.getClass(ancestorName);
      if (!cls) continue;

      for (const method of [...(cls.methods || []), ...(cls.protectedMethods || []), ...(cls.staticMethods || [])]) {
        if (seenMethods.has(method.name)) continue;
        seenMethods.add(method.name);
        methods.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          method,
        });
      }

      for (const prop of [...(cls.properties || []), ...(cls.protectedProperties || [])]) {
        if (seenProps.has(prop.name)) continue;
        seenProps.add(prop.name);
        properties.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          property: prop,
        });
      }

      for (const enumInfo of cls.enums || []) {
        if (seenEnums.has(enumInfo.name)) continue;
        seenEnums.add(enumInfo.name);
        enums.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          enumInfo,
        });
      }
    }

    return { methods, properties, enums };
  }

  getInheritedMembersLimited(
    name: string,
    maxParents = 3,
    source?: "enfusion" | "arma"
  ): {
    methods: MethodSearchResult[];
    properties: PropertySearchResult[];
    enums: EnumSearchResult[];
    parentClassNames: string[];
  } {
    this.ensureLoaded();
    const methods: MethodSearchResult[] = [];
    const properties: PropertySearchResult[] = [];
    const enums: EnumSearchResult[] = [];
    const parentClassNames: string[] = [];

    const chain = this.getInheritanceChain(name, source);
    const ancestors = chain.slice(0, -1);
    const nearest = ancestors.slice(-maxParents).reverse();

    for (const ancestorName of nearest) {
      const cls = this.getClass(ancestorName, source);
      if (!cls) continue;

      parentClassNames.push(cls.name);

      for (const method of [
        ...(cls.methods || []),
        ...(cls.protectedMethods || []),
        ...(cls.staticMethods || []),
      ]) {
        methods.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          method,
        });
      }

      for (const prop of [
        ...(cls.properties || []),
        ...(cls.protectedProperties || []),
      ]) {
        properties.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          property: prop,
        });
      }

      for (const enumInfo of cls.enums || []) {
        enums.push({
          className: cls.name,
          classSource: cls.source,
          classGroup: cls.group,
          enumInfo,
        });
      }
    }

    return { methods, properties, enums, parentClassNames };
  }

  getComponents(): ClassInfo[] {
    this.ensureLoaded();
    const tree = this.getClassTree("ScriptComponent");
    const results: ClassInfo[] = [];
    for (const name of tree.descendants) {
      const cls = this.getClass(name);
      if (cls) results.push(cls);
    }
    return results;
  }

  private scoreClass(cls: ClassInfo, q: string): number {
    const score = nameScore(cls.name.toLowerCase(), q);
    if (score > 0) return score;
    if (cls.brief.toLowerCase().includes(q)) return 30;
    if (cls.description.toLowerCase().includes(q)) return 20;
    return 0;
  }

  private inferComponentCategories(cls: ClassInfo): string[] {
    const categories: string[] = [];
    const nameLower = cls.name.toLowerCase();
    const groupLower = (cls.group || "").toLowerCase();
    const combined = nameLower + " " + groupLower;

    if (combined.includes("character")) categories.push("character");
    if (combined.includes("vehicle")) categories.push("vehicle");
    if (combined.includes("weapon")) categories.push("weapon");
    if (combined.includes("damage") || combined.includes("hitzone")) categories.push("damage");
    if (combined.includes("inventory") || combined.includes("storage")) categories.push("inventory");
    if (combined.includes("aigroup") || combined.includes("aibehavior") || combined.includes("aicomponent") || /(^|_)AI[A-Z_]/.test(cls.name) || /(^|[^a-z])ai([^a-z]|$)/.test(groupLower)) categories.push("ai");
    if (combined.includes("widget") || combined.includes("layout") || combined.includes("hud") || combined.includes("menu")) categories.push("ui");
    if (combined.includes("editor") || combined.includes("workbench")) categories.push("editor");
    if (combined.includes("camera")) categories.push("camera");
    if (combined.includes("sound") || combined.includes("audio")) categories.push("sound");

    if (categories.length === 0) categories.push("general");
    return categories;
  }

  private getEventHandlers(cls: ClassInfo): string[] {
    const handlers: string[] = [];
    const allMethods = [
      ...(cls.methods || []),
      ...(cls.protectedMethods || []),
    ];

    for (const method of allMethods) {
      if (/^(EOn|On)[A-Z]/.test(method.name)) {
        handlers.push(method.name);
      }
    }

    return handlers;
  }

  searchComponents(options: {
    query?: string;
    category?: string;
    event?: string;
    source?: "enfusion" | "arma" | "all";
    limit?: number;
  } = {}): ComponentSearchResult[] {
    this.ensureLoaded();
    const { query, category = "any", event, source = "all", limit = 20 } = options;
    const q = query?.toLowerCase();
    const eventLower = event?.toLowerCase();
    const results: ComponentSearchResult[] = [];

    for (const indexed of this.componentIndex) {
      const cls = source === "all" ? indexed : this.classBySource.get(`${source}:${indexed.name.toLowerCase()}`);
      if (!cls) continue;

      const categories = this.inferComponentCategories(cls);
      if (category !== "any" && !categories.includes(category)) continue;

      const eventHandlers = this.getEventHandlers(cls);
      if (eventLower) {
        const hasMatch = eventHandlers.some((h) => h.toLowerCase().includes(eventLower));
        if (!hasMatch) continue;
      }

      let score = 0;
      if (q) {
        score = this.scoreClass(cls, q);
        if (score === 0) continue;
      } else {
        score = 10;
      }

      results.push({ component: cls, categories, eventHandlers, score });
    }

    results.sort((a, b) => b.score - a.score || a.component.name.localeCompare(b.component.name));
    return results.slice(0, limit);
  }

  hasClass(name: string): boolean {
    this.ensureLoaded();
    return this.classByName.has(name.toLowerCase());
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  getStats(): {
    totalClasses: number;
    totalMethods: number;
    totalEnums: number;
    totalProperties: number;
    totalWikiPages: number;
    totalComponents: number;
  } {
    this.ensureLoaded();
    return {
      totalClasses: this.classByName.size,
      totalMethods: this.methodIndex.size,
      totalEnums: this.enumIndex.size,
      totalProperties: this.propertyIndex.size,
      totalWikiPages: this.wikiPages.length,
      totalComponents: this.componentIndex.length,
    };
  }
}
