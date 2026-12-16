import type { WidgetNode } from "./layout.js";

export interface UIRecipeParam {
  name: string;
  description: string;
  default?: string;
}

export interface UILayoutRecipe {
  id: string;
  name: string;
  description: string;
  category: string;
  subdirectory: string;
  params?: UIRecipeParam[];
  tree: WidgetNode;
  postCreateNotes?: string[];
}

export interface RenderedRecipe {
  tree: WidgetNode;
  subdirectory: string;
  postCreateNotes: string[];
  unresolved: string[];
}

const TOKEN_RE = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

function substitute(value: string, params: Record<string, string>, unresolved: Set<string>): string {
  return value.replace(TOKEN_RE, (_match, key: string) => {
    if (Object.prototype.hasOwnProperty.call(params, key)) {
      return params[key];
    }
    unresolved.add(key);
    return _match;
  });
}

function substituteNode(
  node: WidgetNode,
  params: Record<string, string>,
  unresolved: Set<string>
): WidgetNode {
  const out: WidgetNode = {
    type: substitute(node.type, params, unresolved),
    name: substitute(node.name, params, unresolved),
  };

  if (node.slot) {
    const slot: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node.slot)) {
      slot[k] = typeof v === "string" ? substitute(v, params, unresolved) : v;
    }
    out.slot = slot as WidgetNode["slot"];
  }

  if (node.props) {
    const props: Record<string, string> = {};
    for (const [k, v] of Object.entries(node.props)) {
      props[substitute(k, params, unresolved)] = substitute(v, params, unresolved);
    }
    out.props = props;
  }

  if (node.font) {
    out.font = {
      font: substitute(node.font.font, params, unresolved),
      shadowSize: node.font.shadowSize,
      shadowColor:
        node.font.shadowColor !== undefined
          ? substitute(node.font.shadowColor, params, unresolved)
          : undefined,
    };
  }

  if (node.children) {
    out.children = node.children.map((c) => substituteNode(c, params, unresolved));
  }

  return out;
}

export function renderRecipe(
  recipe: UILayoutRecipe,
  params: Record<string, string> = {}
): RenderedRecipe {
  const resolved: Record<string, string> = {};
  for (const p of recipe.params ?? []) {
    if (p.default !== undefined) resolved[p.name] = p.default;
  }
  for (const [k, v] of Object.entries(params)) {
    resolved[k] = v;
  }

  const unresolved = new Set<string>();
  const tree = substituteNode(recipe.tree, resolved, unresolved);

  return {
    tree,
    subdirectory: recipe.subdirectory,
    postCreateNotes: recipe.postCreateNotes ?? [],
    unresolved: Array.from(unresolved),
  };
}
