import { resolve } from "node:path";
import { localDocSource, dirDocSource, type DocSource } from "./source-local.js";
import { downloadDocs } from "./source-remote.js";
import {
  parseAnnotatedPage,
  parseClassPage,
  parseHierarchyPage,
  parseGroupPage,
  parseTutorialPage,
} from "./doxygen-parser.js";
import { writeOutput, type ScrapeOutput } from "./writer.js";
import { logger } from "../utils/logger.js";
import type { ClassInfo, GroupInfo, HierarchyNode, WikiPage } from "../index/types.js";

export interface ScrapeOptions {
  source: "local" | "remote";
  workbenchPath: string;
  dataDir: string;
  resume?: boolean;
}

function scrapeDocs(
  docs: DocSource,
  source: "enfusion" | "arma"
): {
  classes: ClassInfo[];
  groups: GroupInfo[];
  hierarchy: HierarchyNode[];
  wikiPages: WikiPage[];
} {
  const classes: ClassInfo[] = [];
  const groups: GroupInfo[] = [];
  let hierarchy: HierarchyNode[] = [];
  const wikiPages: WikiPage[] = [];

  const annotatedHtml = docs.read("annotated.html");
  if (!annotatedHtml) {
    logger.error(`Could not read annotated.html from ${source} docs`);
    return { classes, groups, hierarchy, wikiPages };
  }

  const classList = parseAnnotatedPage(annotatedHtml);
  logger.info(`Found ${classList.length} classes in ${source} annotated.html`);

  const hierarchyHtml = docs.read("hierarchy.html");
  if (hierarchyHtml) {
    hierarchy = parseHierarchyPage(hierarchyHtml);
    logger.info(`Parsed ${hierarchy.length} hierarchy nodes from ${source}`);
  }

  let processed = 0;
  for (const entry of docs.list(/^interface[A-Za-z].*\.html$/)) {
    if (entry.filename.includes("-members")) continue;

    try {
      const classInfo = parseClassPage(entry.html, source, entry.filename);
      if (classInfo.name) {
        classes.push(classInfo);
      }
    } catch (e) {
      logger.warn(`Failed to parse ${entry.filename}: ${e}`);
    }

    processed++;
    if (processed % 200 === 0) {
      logger.info(`  Parsed ${processed} class pages from ${source}...`);
    }
  }
  logger.info(`Parsed ${classes.length} classes from ${source}`);

  for (const entry of docs.list(/^group__.*\.html$/)) {
    try {
      const group = parseGroupPage(entry.html);
      if (group.name) {
        groups.push({ ...group, source });
      }
    } catch (e) {
      logger.warn(`Failed to parse group ${entry.filename}: ${e}`);
    }
  }
  logger.info(`Parsed ${groups.length} groups from ${source}`);

  for (const entry of docs.list(/^Page_.*\.html$/)) {
    try {
      const page = parseTutorialPage(entry.html, source, entry.filename);
      if (page.title) {
        wikiPages.push(page);
      }
    } catch (e) {
      logger.warn(`Failed to parse tutorial ${entry.filename}: ${e}`);
    }
  }
  logger.info(`Parsed ${wikiPages.length} tutorial pages from ${source}`);

  const hChildMap = new Map<string, string[]>();
  const hParentMap = new Map<string, string[]>();

  for (const node of hierarchy) {
    for (const child of node.children) {
      let children = hChildMap.get(node.name);
      if (!children) {
        children = [];
        hChildMap.set(node.name, children);
      }
      children.push(child);

      let parents = hParentMap.get(child);
      if (!parents) {
        parents = [];
        hParentMap.set(child, parents);
      }
      if (!parents.includes(node.name)) {
        parents.push(node.name);
      }
    }
  }

  const classesInHierarchy = new Set([...hChildMap.keys(), ...hParentMap.keys()]);

  for (const cls of classes) {
    if (classesInHierarchy.has(cls.name)) {
      cls.parents = hParentMap.get(cls.name) ?? [];
      cls.children = hChildMap.get(cls.name) ?? [];
    }
  }

  const classMap = new Map(classes.map((c) => [c.name, c]));
  for (const cls of classes) {
    cls.parents = cls.parents.filter((parentName) => {
      const parentCls = classMap.get(parentName);
      if (!parentCls) return true;
      if (parentCls.parents.includes(cls.name)) {
        const clsIsScr = cls.name.startsWith("SCR_") && !parentName.startsWith("SCR_");
        if (clsIsScr) return true;
        const parentIsScr = parentName.startsWith("SCR_") && !cls.name.startsWith("SCR_");
        if (parentIsScr) return false;
        return (parentCls.children.length >= cls.children.length);
      }
      return true;
    });
  }

  logger.info(
    `Hierarchy cross-reference: ${classesInHierarchy.size} classes updated from hierarchy data`
  );

  return { classes, groups, hierarchy, wikiPages };
}

export async function scrape(options: ScrapeOptions): Promise<void> {
  logger.info(`Starting scrape (source: ${options.source})`);

  const cacheDir = resolve(options.dataDir, "..", ".scraper-cache");
  const openDocs = async (source: "enfusion" | "arma"): Promise<DocSource> => {
    if (options.source === "remote") {
      const fallback = localDocSource(options.workbenchPath, source);
      return dirDocSource(
        await downloadDocs(source, resolve(cacheDir, source), options.resume, fallback)
      );
    }
    const docs = localDocSource(options.workbenchPath, source);
    if (!docs) throw new Error(`No local ${source} docs in ${options.workbenchPath}; try --source remote`);
    return docs;
  };

  logger.info("=== Scraping Enfusion Engine API ===");
  const enfusion = scrapeDocs(await openDocs("enfusion"), "enfusion");

  logger.info("=== Scraping Arma Reforger API ===");
  const arma = scrapeDocs(await openDocs("arma"), "arma");

  if (enfusion.classes.length === 0 || arma.classes.length === 0) {
    throw new Error(
      `Scrape produced no classes (enfusion=${enfusion.classes.length}, arma=${arma.classes.length}); data/ left untouched`
    );
  }

  const output: ScrapeOutput = {
    enfusionClasses: enfusion.classes,
    armaClasses: arma.classes,
    hierarchy: [...enfusion.hierarchy, ...arma.hierarchy],
    groups: [...enfusion.groups, ...arma.groups],
    wikiPages: [...enfusion.wikiPages, ...arma.wikiPages],
  };

  writeOutput(options.dataDir, output);
}
