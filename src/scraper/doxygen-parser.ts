import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";
import type {
  ClassInfo,
  MethodInfo,
  ParamInfo,
  EnumInfo,
  EnumValue,
  PropertyInfo,
  GroupInfo,
  HierarchyNode,
  WikiPage,
} from "../index/types.js";

function loadDoc(html: string): cheerio.CheerioAPI {
  const $ = cheerio.load(html);
  $("div.ttc").remove();
  $("a").filter((_i, el) => $(el).text().trim() === "More...").remove();
  return $;
}

export function parseAnnotatedPage(
  html: string
): Array<{ name: string; url: string; brief: string }> {
  const $ = cheerio.load(html);
  const results: Array<{ name: string; url: string; brief: string }> = [];

  $("table.directory tr").each((_i, row) => {
    const $row = $(row);
    const link = $row.find("td.entry a.el");
    if (!link.length) return;

    const name = link.text().trim();
    const url = link.attr("href") || "";
    const brief = $row.find("td.desc").text().trim();

    if (name && url) {
      results.push({ name, url, brief });
    }
  });

  return results;
}

export function parseClassPage(
  html: string,
  source: "enfusion" | "arma",
  filename: string
): ClassInfo {
  const $ = loadDoc(html);

  const titleDiv = $("div.headertitle div.title").first().clone();
  titleDiv.children().remove();
  const titleText = titleDiv.text().trim();
  const name = titleText
    .replace(/\s*(Interface|Class)( Template)? Reference\s*$/, "")
    .replace(/\s*<.*>$/, "")
    .trim();

  const group = $("div.ingroups a.el").first().text().trim();

  const brief = $("div.contents > p").first().text().trim();

  const detailSection = $("div.textblock").clone();
  detailSection.find("dl.section.examples").remove();
  const description = detailSection
    .map((_i, el) => $(el).text().trim())
    .get()
    .filter(Boolean)
    .join("\n\n");

  const parents: string[] = [];
  const children: string[] = [];

  try {
  const mapAreas = $("map area");
  if (mapAreas.length > 0) {
    const entries: Array<{ alt: string; x1: number; y1: number }> = [];
    mapAreas.each((_i, area) => {
      const alt = $(area).attr("alt") || "";
      const coords = $(area).attr("coords") || "";
      if (!alt || alt === name) return;
      const parts = coords.split(",").map(Number);
      if (parts.length >= 4) {
        entries.push({ alt, x1: parts[0], y1: parts[1] });
      }
    });

    if (entries.length > 0) {
      entries.sort((a, b) => a.y1 - b.y1);

      const minX = Math.min(...entries.map((e) => e.x1));

      if (entries.length === 1) {
        if (entries[0].y1 === 0 && entries[0].x1 <= minX + 10) {
          parents.push(entries[0].alt);
        } else {
          children.push(entries[0].alt);
        }
      } else {
        const mainCol = entries.filter((e) => e.x1 <= minX + 10);

        let gapY = -1;
        if (mainCol.length >= 2) {
          let maxGap = 0;
          let splitIdx = 0;
          for (let i = 1; i < mainCol.length; i++) {
            const gap = mainCol[i].y1 - mainCol[i - 1].y1;
            if (gap > maxGap) {
              maxGap = gap;
              splitIdx = i;
            }
          }

          if (mainCol.length === 2) {
            gapY = (mainCol[0].y1 + mainCol[1].y1) / 2;
          } else {
            const avgSpacing = (mainCol[mainCol.length - 1].y1 - mainCol[0].y1)
              / (mainCol.length - 1);

            if (maxGap > avgSpacing * 1.5 && splitIdx > 0) {
              gapY = (mainCol[splitIdx - 1].y1 + mainCol[splitIdx].y1) / 2;
            }
          }
        }

        for (const entry of entries) {
          if (gapY >= 0 && entry.y1 < gapY) {
            parents.push(entry.alt);
          } else if (entry.x1 <= minX + 10) {
            children.push(entry.alt);
          }
        }
      }
    }
  }
  } catch {
  }

  const methods = parseMemberTable($, "pub-methods");

  methods.push(...parseStrayProtoDeclarations($, methods));

  const protectedMethods = parseMemberTable($, "pro-methods");
  protectedMethods.push(...parseMemberTable($, "pro-static-methods"));

  const staticMethods = parseMemberTable($, "pub-static-methods");

  const properties = parsePropertyTable($, "pub-attribs");

  const protectedProperties = parsePropertyTable($, "pro-attribs");
  protectedProperties.push(...parsePropertyTable($, "pro-static-attribs"));

  const staticAttribs = parsePropertyTable($, "pub-static-attribs");
  properties.push(...staticAttribs);

  const enums = parseEnumSection($);

  const sourceFile = extractSourceFile($);

  const docsUrl = `https://community.bistudio.com/wikidata/external-data/arma-reforger/${
    source === "enfusion"
      ? "EnfusionScriptAPIPublic"
      : "ArmaReforgerScriptAPIPublic"
  }/${filename}`;

  return {
    name,
    source,
    brief,
    description,
    parents,
    children,
    group,
    sourceFile,
    methods,
    protectedMethods,
    staticMethods,
    enums,
    properties,
    protectedProperties,
    docsUrl,
  };
}

function parseMemberTable(
  $: cheerio.CheerioAPI,
  sectionId: string
): MethodInfo[] {
  const methods: MethodInfo[] = [];

  const headingAnchor = $(`a#${sectionId}`);
  if (!headingAnchor.length) return methods;

  const table = headingAnchor.closest("table.memberdecls");
  if (!table.length) return methods;

  let inSection = false;

  table.find("tr").each((_i, row) => {
    const $row = $(row);
    const rowClass = $row.attr("class") || "";

    if (rowClass === "heading") {
      const anchor = $row.find(`a#${sectionId}`);
      if (anchor.length) {
        inSection = true;
        return;
      }
      if (inSection) {
        inSection = false;
        return false;
      }
      return;
    }

    if (!inSection) return;

    if (rowClass.startsWith("memitem:")) {
      const returnType = $row.find("td.memItemLeft").text().trim();
      const rightCell = $row.find("td.memItemRight");
      const methodName = rightCell.find("a.el").first().text().trim();

      if (!methodName) return;

      const fullRight = rightCell.text().trim();
      const signature = `${returnType} ${fullRight}`.replace(/\s+/g, " ").trim();

      const params = parseParamsFromSignature(fullRight);

      const hash = rowClass.split(":")[1];
      const descRow = table.find(`tr.memdesc\\:${hash}`);
      const brief = descRow.find("td.mdescRight").text().trim();
      const detail = memberDetail($, hash);

      methods.push({
        name: methodName,
        returnType,
        signature,
        params,
        description: detail.length > brief.length ? detail : brief,
      });
    }
  });

  return methods;
}

function parseStrayProtoDeclarations(
  $: cheerio.CheerioAPI,
  known: MethodInfo[]
): MethodInfo[] {
  const seen = new Set(known.map((m) => m.name));
  const found: MethodInfo[] = [];
  let comment: string[] = [];

  $("div.fragment div.line").each((_i, el) => {
    const line = $(el).text().replace(/\s+/g, " ").trim();
    const m = line.match(/^(proto\b[^;(]*?)\s*\b(\w+)\s*\(([^)]*)\)\s*;$/);
    if (!m) {
      comment = line.startsWith("*") ? [...comment, line.replace(/^\*+\s*/, "")] : [];
      return;
    }
    const [, returnType, name, paramStr] = m;
    if (!seen.has(name)) {
      seen.add(name);
      found.push({
        name,
        returnType,
        signature: `${returnType} ${name} (${paramStr})`,
        params: parseParamsFromSignature(`(${paramStr})`),
        description: comment.join(" "),
      });
    }
    comment = [];
  });

  return found;
}

function parseParamsFromSignature(
  sigText: string
): ParamInfo[] {
  const params: ParamInfo[] = [];

  const parenMatch = sigText.match(/\(([^)]*)\)/);
  if (!parenMatch || !parenMatch[1].trim()) return params;

  const paramStr = parenMatch[1].trim();
  if (!paramStr) return params;

  const parts = paramStr.split(",");

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    let defaultValue = "";
    let mainPart = trimmed;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx !== -1) {
      defaultValue = trimmed.slice(eqIdx + 1).trim();
      mainPart = trimmed.slice(0, eqIdx).trim();
    }

    const tokens = mainPart.split(/\s+/);
    if (tokens.length >= 2) {
      const paramName = tokens[tokens.length - 1];
      const paramType = tokens.slice(0, -1).join(" ");
      params.push({ name: paramName, type: paramType, defaultValue });
    } else if (tokens.length === 1) {
      params.push({ name: "", type: tokens[0], defaultValue });
    }
  }

  return params;
}

function parsePropertyTable(
  $: cheerio.CheerioAPI,
  sectionId: string
): PropertyInfo[] {
  const properties: PropertyInfo[] = [];

  const headingAnchor = $(`a#${sectionId}`);
  if (!headingAnchor.length) return properties;

  const table = headingAnchor.closest("table.memberdecls");
  if (!table.length) return properties;

  let inSection = false;

  table.find("tr").each((_i, row) => {
    const $row = $(row);
    const rowClass = $row.attr("class") || "";

    if (rowClass === "heading") {
      const anchor = $row.find(`a#${sectionId}`);
      if (anchor.length) {
        inSection = true;
        return;
      }
      if (inSection) {
        inSection = false;
        return false;
      }
      return;
    }

    if (!inSection) return;

    if (rowClass.startsWith("memitem:")) {
      const propType = $row.find("td.memItemLeft").text().trim();
      const rightCell = $row.find("td.memItemRight");
      const propName = rightCell.find("a.el").first().text().trim() || rightCell.text().trim();

      if (!propName) return;

      const hash = rowClass.split(":")[1];
      const descRow = table.find(`tr.memdesc\\:${hash}`);
      const desc = descRow.find("td.mdescRight").text().trim();

      properties.push({
        name: propName,
        type: propType,
        description: desc,
      });
    }
  });

  return properties;
}

function parseEnumSection($: cheerio.CheerioAPI): EnumInfo[] {
  const enums: EnumInfo[] = [];

  for (const sectionId of ["pub-types", "pro-types", "enum-members"]) {
    const headingAnchor = $(`a#${sectionId}`);
    if (!headingAnchor.length) continue;

    const table = headingAnchor.closest("table.memberdecls");
    if (!table.length) continue;

    let inSection = false;

    table.find("tr").each((_i, row) => {
      const $row = $(row);
      const rowClass = $row.attr("class") || "";

      if (rowClass === "heading") {
        const anchor = $row.find(`a#${sectionId}`);
        if (anchor.length) {
          inSection = true;
          return;
        }
        if (inSection) {
          inSection = false;
          return false;
        }
        return;
      }

      if (!inSection) return;

      if (rowClass.startsWith("memitem:")) {
        const leftText = $row.find("td.memItemLeft").text().trim();
        const rightCell = $row.find("td.memItemRight");
        const enumName = rightCell.find("a.el").first().text().trim();

        if (!enumName || !leftText.includes("enum")) return;

        const hash = rowClass.split(":")[1];

        const descRow = table.find(`tr.memdesc\\:${hash}`);
        const desc = descRow.find("td.mdescRight").text().trim();

        const values = parseEnumValuesFromBrief($, hash, rightCell.text());

        enums.push({
          name: enumName,
          description: desc,
          values,
        });
      }
    });
  }

  return enums;
}

function parseEnumValuesFromBrief(
  $: cheerio.CheerioAPI,
  memberHash: string,
  briefText: string
): EnumValue[] {
  const values: EnumValue[] = [];

  const memdoc = memberDoc($, memberHash);

  if (memdoc.length) {
    const fieldTable = memdoc.find("table.fieldtable");
    if (fieldTable.length) {
      fieldTable.find("tr").each((_i, tr) => {
        const $tr = $(tr);
        const cells = $tr.find("td");
        if (cells.length >= 1) {
          const valName = cells.eq(0).find("em").text().trim()
            || cells.eq(0).text().trim();
          const valDesc = cells.length >= 2 ? cells.eq(1).text().trim() : "";

          if (valName && valName !== "Enumerator") {
            values.push({ name: valName, value: "", description: valDesc });
          }
        }
      });
      if (values.length > 0) return values;
    }

    const dl = memdoc.find("dl");
    if (dl.length) {
      let currentName = "";
      dl.find("dt").each((_i, dt) => {
        currentName = $(dt).find("em").text().trim() || $(dt).text().trim();
        const dd = $(dt).next("dd");
        if (dd.length && currentName) {
          values.push({ name: currentName, value: "", description: dd.text().trim() });
          currentName = "";
        }
      });
      if (values.length > 0) return values;
    }
  }

  const braceMatch = briefText.match(/\{([^}]*)\}/);
  if (braceMatch) {
    const valStr = braceMatch[1];
    const parts = valStr.split(",");
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;

      const eqIdx = trimmed.indexOf("=");
      if (eqIdx !== -1) {
        values.push({
          name: trimmed.slice(0, eqIdx).trim(),
          value: trimmed.slice(eqIdx + 1).trim(),
          description: "",
        });
      } else {
        values.push({ name: trimmed, value: "", description: "" });
      }
    }
  }

  return values;
}

function memberDoc($: cheerio.CheerioAPI, hash: string): cheerio.Cheerio<AnyNode> {
  return $(`a[id="${hash}"]`).nextAll("div.memitem").first().find("div.memdoc").first();
}

function memberDetail($: cheerio.CheerioAPI, hash: string): string {
  const text = memberDoc($, hash).text().replace(/\s+/g, " ").trim();
  return text.length > 500 ? text.slice(0, 500) + "..." : text;
}

function extractSourceFile($: cheerio.CheerioAPI): string {
  const generatedFrom = $("div.contents ul li")
    .filter((_i, el) => /\.c$/.test($(el).text().trim()))
    .first()
    .text()
    .trim();
  if (generatedFrom) return generatedFrom;

  const definitionText = $("div.contents")
    .find("p")
    .filter((_i, el) => $(el).text().includes("Definition at line"))
    .first()
    .text();

  const match = definitionText.match(/of file\s+(.+?)\.?\s*$/);
  return match ? match[1].trim() : "";
}

export function parseHierarchyPage(html: string): HierarchyNode[] {
  const $ = cheerio.load(html);
  const nodes: Map<string, HierarchyNode> = new Map();

  const dirTable = $("table.directory");
  if (dirTable.length) {
    const idToName: Map<string, string> = new Map();

    dirTable.find("tr[id^='row_']").each((_i, row) => {
      const rowId = $(row).attr("id") || "";
      const link = $(row).find("a.el").first();
      const name = link.text().trim();
      if (!name || !rowId) return;

      idToName.set(rowId, name);

      if (!nodes.has(name)) {
        nodes.set(name, { name, children: [] });
      }

      const segments = rowId.replace(/^row_/, "").replace(/_$/, "").split("_");
      if (segments.length > 1) {
        const parentId = "row_" + segments.slice(0, -1).join("_") + "_";
        const parentName = idToName.get(parentId);
        if (parentName && nodes.has(parentName)) {
          const parent = nodes.get(parentName)!;
          if (!parent.children.includes(name)) {
            parent.children.push(name);
          }
        }
      }
    });

    if (nodes.size > 0) {
      return Array.from(nodes.values());
    }
  }

  function processListItems(
    items: cheerio.Cheerio<AnyNode>,
    parentName: string | null
  ) {
    items.each((_i, li) => {
      const $li = $(li);
      const link = $li.children("a.el, span > a.el").first();
      const name = link.text().trim() || $li.children("span").first().text().trim();

      if (!name) return;

      if (!nodes.has(name)) {
        nodes.set(name, { name, children: [] });
      }

      if (parentName && nodes.has(parentName)) {
        const parent = nodes.get(parentName)!;
        if (!parent.children.includes(name)) {
          parent.children.push(name);
        }
      }

      const childList = $li.children("ul").children("li");
      if (childList.length > 0) {
        processListItems(childList, name);
      }
    });
  }

  const topList = $("div.contents > div.directory ul").first();
  if (topList.length) {
    processListItems(topList.children("li"), null);
  } else {
    const altList = $("div.contents ul").first();
    if (altList.length) {
      processListItems(altList.children("li"), null);
    }
  }

  return Array.from(nodes.values());
}

export function parseGroupPage(html: string): GroupInfo {
  const $ = loadDoc(html);

  const titleText = $("div.headertitle div.title").first().text().trim();
  const name = titleText.replace(/\s*Module Reference\s*$/, "").trim();

  const description = $("div.contents div.textblock").first().text().trim();

  const classes: string[] = [];
  $("table.memberdecls tr.memitem\\:").each((_i, row) => {
  });

  $("table.memberdecls a.el").each((_i, link) => {
    const href = $(link).attr("href") || "";
    if (href.startsWith("interface") && href.endsWith(".html")) {
      const className = $(link).text().trim();
      if (className && !classes.includes(className)) {
        classes.push(className);
      }
    }
  });

  return { name, description, classes, enums: parseEnumSection($) };
}

export function parseTutorialPage(
  html: string,
  source: "enfusion" | "arma",
  filename: string
): WikiPage {
  const $ = cheerio.load(html);

  const title = $("div.headertitle div.title").first().text().trim();

  const content = $("div.contents div.textblock")
    .map((_i, el) => $(el).text().trim())
    .get()
    .join("\n\n");

  return {
    title,
    source,
    content,
    filename,
  };
}
