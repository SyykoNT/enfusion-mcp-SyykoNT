import { createNode, serialize, type EnfusionNode } from "../formats/enfusion-text.js";
import { generateGuid } from "../formats/guid.js";

export interface LayoutSlotDef {
  anchor?: string;
  positionX?: number;
  positionY?: number;
  sizeX?: number;
  sizeY?: number;
  offsetLeft?: number;
  offsetTop?: number;
  offsetRight?: number;
  offsetBottom?: number;
  padding?: string;
  horizontalAlign?: string | number;
  verticalAlign?: string | number;
  sizeMode?: string;
  fillWeight?: number;
  sizeToContent?: boolean | string;
}

export interface FontDef {
  font: string;
  shadowSize?: number;
  shadowColor?: string;
}

export interface WidgetComponentDef {
  type: string;
  props?: Record<string, string>;
}

export interface WidgetNode {
  type: string;
  name: string;
  inherits?: string;
  slot?: LayoutSlotDef;
  props?: Record<string, string>;
  quotedProps?: string[];
  font?: FontDef;
  components?: WidgetComponentDef[];
  children?: WidgetNode[];
}

const WIDGET_ALIASES: Record<string, string> = {
  Frame: "FrameWidgetClass",
  VerticalLayout: "VerticalLayoutWidgetClass",
  HorizontalLayout: "HorizontalLayoutWidgetClass",
  SizeLayout: "SizeLayoutWidgetClass",
  ScrollLayout: "ScrollLayoutWidgetClass",
  Overlay: "OverlayWidgetClass",
  Scale: "ScaleWidgetClass",
  Text: "TextWidgetClass",
  RichText: "RichTextWidgetClass",
  Image: "ImageWidgetClass",
  ProgressBar: "ProgressBarWidgetClass",
  Button: "ButtonWidgetClass",
};

export function resolveWidgetClass(type: string): string {
  if (WIDGET_ALIASES[type]) return WIDGET_ALIASES[type];
  return type;
}

const SLOT_TYPE_BY_PARENT: Record<string, string> = {
  FrameWidgetClass: "FrameWidgetSlot",
  VerticalLayoutWidgetClass: "LayoutSlot",
  HorizontalLayoutWidgetClass: "LayoutSlot",
  SizeLayoutWidgetClass: "LayoutSlot",
  ScrollLayoutWidgetClass: "LayoutSlot",
  OverlayWidgetClass: "OverlayWidgetSlot",
  ScaleWidgetClass: "AlignableSlot",
};

export function slotTypeForParent(parentClass: string): string {
  return SLOT_TYPE_BY_PARENT[parentClass] ?? "LayoutSlot";
}

const SLOT_KEY_ORDER: [keyof LayoutSlotDef, string][] = [
  ["anchor", "Anchor"],
  ["positionX", "PositionX"],
  ["offsetLeft", "OffsetLeft"],
  ["positionY", "PositionY"],
  ["offsetTop", "OffsetTop"],
  ["sizeX", "SizeX"],
  ["offsetRight", "OffsetRight"],
  ["sizeY", "SizeY"],
  ["offsetBottom", "OffsetBottom"],
  ["padding", "Padding"],
  ["horizontalAlign", "HorizontalAlign"],
  ["verticalAlign", "VerticalAlign"],
  ["sizeMode", "SizeMode"],
  ["fillWeight", "FillWeight"],
  ["sizeToContent", "SizeToContent"],
];

function slotValueToString(value: unknown): string {
  if (typeof value === "boolean") return value ? "1" : "0";
  return String(value);
}

function buildSlotNode(slotType: string, slot: LayoutSlotDef): EnfusionNode {
  const node = createNode("Slot", {
    id: `{${generateGuid()}}`,
  });
  node.className = slotType;
  for (const [key, enfKey] of SLOT_KEY_ORDER) {
    const value = slot[key];
    if (value !== undefined) {
      node.properties.push({ key: enfKey, value: slotValueToString(value) });
    }
  }
  return node;
}

function buildFontNode(font: FontDef): EnfusionNode {
  const node = createNode("FontProperties", {
    id: `{${generateGuid()}}`,
  });
  node.className = "FontProperties";
  node.properties.push({ key: "Font", value: font.font });
  if (font.shadowSize !== undefined) {
    node.properties.push({ key: "ShadowSize", value: String(font.shadowSize) });
  }
  if (font.shadowColor !== undefined) {
    node.properties.push({ key: "ShadowColor", value: font.shadowColor });
  }
  return node;
}

const ALWAYS_QUOTED_PROPS = new Set([
  "Name",
  "Text",
  "Texture",
  "Image",
  "Font",
  "Mask",
  "MaskImage",
  "Prefab",
  "DestinationPath",
]);

export function isStringValuedProp(key: string): boolean {
  return ALWAYS_QUOTED_PROPS.has(key) || /^m_s[A-Z]/.test(key);
}

function buildComponentsNode(components: WidgetComponentDef[]): EnfusionNode {
  const block = createNode("components");
  for (const comp of components) {
    const node = createNode(comp.type, { id: `{${generateGuid()}}` });
    for (const [key, value] of Object.entries(comp.props ?? {})) {
      node.properties.push(
        isStringValuedProp(key) ? { key, value, quoted: true } : { key, value }
      );
    }
    block.children.push(node);
  }
  return block;
}

function buildWidgetNode(widget: WidgetNode, parentClass: string | null): EnfusionNode {
  const cls = resolveWidgetClass(widget.type);
  const isRoot = parentClass === null;

  const node = createNode(cls, {
    id: isRoot ? undefined : `{${generateGuid()}}`,
    inheritance: widget.inherits,
  });

  node.properties.push({ key: "Name", value: widget.name, quoted: true });

  if (widget.props) {
    const forceQuoted = new Set(widget.quotedProps ?? []);
    for (const [key, value] of Object.entries(widget.props)) {
      const quote = forceQuoted.has(key) || isStringValuedProp(key);
      node.properties.push(quote ? { key, value, quoted: true } : { key, value });
    }
  }

  if (!isRoot && widget.slot) {
    node.children.push(buildSlotNode(slotTypeForParent(parentClass!), widget.slot));
  }

  if (widget.font) {
    node.children.push(buildFontNode(widget.font));
  }

  if (widget.components && widget.components.length > 0) {
    node.children.push(buildComponentsNode(widget.components));
  }

  if (widget.children && widget.children.length > 0) {
    const block = createNode("");
    for (const child of widget.children) {
      block.children.push(buildWidgetNode(child, cls));
    }
    node.children.push(block);
  }

  return node;
}

export function generateLayoutTree(root: WidgetNode, _description?: string): string {
  const rootNode = buildWidgetNode(root, null);
  return serialize(rootNode);
}

export type LayoutType = "hud" | "menu" | "dialog" | "list" | "custom";

export interface WidgetDef {
  type: string;
  name: string;
  anchor?: string;
  offset?: string;
  properties?: Record<string, string>;
  children?: WidgetDef[];
}

export interface LayoutOptions {
  name: string;
  layoutType: LayoutType;
  rootWidgetType?: string;
  anchor?: string;
  offset?: string;
  widgets?: WidgetDef[];
  description?: string;
}

interface LayoutTypeConfig {
  rootWidgetType: string;
  defaultAnchor: string;
  defaultOffset: string;
  defaultWidgets: WidgetDef[];
}

const LAYOUT_CONFIGS: Record<LayoutType, LayoutTypeConfig> = {
  hud: {
    rootWidgetType: "FrameWidgetClass",
    defaultAnchor: "0 1 0 1",
    defaultOffset: "20 -120 220 -20",
    defaultWidgets: [
      {
        type: "ImageWidgetClass",
        name: "Background",
        anchor: "0 0 1 1",
        offset: "0 0 0 0",
        properties: { Color: "0 0 0 150" },
      },
      {
        type: "TextWidgetClass",
        name: "TitleText",
        anchor: "0 0 1 0",
        offset: "8 5 -8 25",
        properties: { Text: "HUD Widget", ExactFontSize: "14" },
      },
    ],
  },
  menu: {
    rootWidgetType: "FrameWidgetClass",
    defaultAnchor: "0.5 0.5 0.5 0.5",
    defaultOffset: "-200 -150 200 150",
    defaultWidgets: [
      {
        type: "ImageWidgetClass",
        name: "Background",
        anchor: "0 0 1 1",
        offset: "0 0 0 0",
        properties: { Color: "20 20 20 220" },
      },
      {
        type: "TextWidgetClass",
        name: "TitleText",
        anchor: "0 0 1 0",
        offset: "16 10 -16 40",
        properties: { Text: "Menu Title", ExactFontSize: "24", Align: "1" },
      },
    ],
  },
  dialog: {
    rootWidgetType: "FrameWidgetClass",
    defaultAnchor: "0.5 0.5 0.5 0.5",
    defaultOffset: "-160 -100 160 100",
    defaultWidgets: [
      {
        type: "ImageWidgetClass",
        name: "Background",
        anchor: "0 0 1 1",
        offset: "0 0 0 0",
        properties: { Color: "30 30 30 230" },
      },
      {
        type: "TextWidgetClass",
        name: "MessageText",
        anchor: "0 0 1 0.7",
        offset: "16 16 -16 -16",
        properties: { Text: "Dialog message", ExactFontSize: "16" },
      },
      {
        type: "ButtonWidgetClass",
        name: "ConfirmButton",
        anchor: "0.5 0.7 0.5 0.7",
        offset: "-60 10 60 40",
        properties: { Text: "OK" },
      },
    ],
  },
  list: {
    rootWidgetType: "FrameWidgetClass",
    defaultAnchor: "0 0 0.3 1",
    defaultOffset: "10 10 -10 -10",
    defaultWidgets: [
      {
        type: "ImageWidgetClass",
        name: "Background",
        anchor: "0 0 1 1",
        offset: "0 0 0 0",
        properties: { Color: "10 10 10 200" },
      },
      {
        type: "TextWidgetClass",
        name: "ListTitle",
        anchor: "0 0 1 0",
        offset: "8 5 -8 25",
        properties: { Text: "List", ExactFontSize: "16" },
      },
    ],
  },
  custom: {
    rootWidgetType: "FrameWidgetClass",
    defaultAnchor: "0 0 1 1",
    defaultOffset: "0 0 0 0",
    defaultWidgets: [],
  },
};

function parseOffset(offset: string): Partial<LayoutSlotDef> {
  const parts = offset.trim().split(/\s+/).map(Number);
  const out: Partial<LayoutSlotDef> = {};
  if (parts.length > 0 && !Number.isNaN(parts[0])) out.offsetLeft = parts[0];
  if (parts.length > 1 && !Number.isNaN(parts[1])) out.offsetTop = parts[1];
  if (parts.length > 2 && !Number.isNaN(parts[2])) out.offsetRight = parts[2];
  if (parts.length > 3 && !Number.isNaN(parts[3])) out.offsetBottom = parts[3];
  return out;
}

function widgetDefToNode(def: WidgetDef): WidgetNode {
  let slot: LayoutSlotDef | undefined;
  if (def.anchor || def.offset) {
    slot = {};
    if (def.anchor) slot.anchor = def.anchor;
    if (def.offset) Object.assign(slot, parseOffset(def.offset));
  }
  return {
    type: def.type,
    name: def.name,
    slot,
    props: def.properties,
    children: def.children?.map(widgetDefToNode),
  };
}

export function generateLayout(opts: LayoutOptions): string {
  const config = LAYOUT_CONFIGS[opts.layoutType];
  const rootType = opts.rootWidgetType || config.rootWidgetType;
  const panelAnchor = opts.anchor || config.defaultAnchor;
  const panelOffset = opts.offset || config.defaultOffset;

  const allWidgets: WidgetDef[] = [
    ...config.defaultWidgets,
    ...(opts.widgets ?? []),
  ];

  const panel: WidgetNode = {
    type: rootType,
    name: `${opts.name}Panel`,
    slot: { anchor: panelAnchor, ...parseOffset(panelOffset) },
    children: allWidgets.map(widgetDefToNode),
  };

  const root: WidgetNode = {
    type: "FrameWidgetClass",
    name: `${opts.name}Root`,
    children: [panel],
  };

  return generateLayoutTree(root, opts.description);
}

export function getLayoutSubdirectory(): string {
  return "UI/layouts";
}

export function getLayoutFilename(name: string): string {
  return `${name}.layout`;
}
