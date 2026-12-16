export interface ParamInfo {
  name: string;
  type: string;
  defaultValue: string;
}

export interface MethodInfo {
  name: string;
  returnType: string;
  signature: string;
  params: ParamInfo[];
  description: string;
}

export interface EnumValue {
  name: string;
  value: string;
  description: string;
}

export interface EnumInfo {
  name: string;
  description: string;
  values: EnumValue[];
}

export interface PropertyInfo {
  name: string;
  type: string;
  description: string;
}

export interface ClassInfo {
  name: string;
  source: "enfusion" | "arma";
  brief: string;
  description: string;
  parents: string[];
  children: string[];
  group: string;
  sourceFile: string;
  methods: MethodInfo[];
  protectedMethods: MethodInfo[];
  staticMethods: MethodInfo[];
  enums: EnumInfo[];
  properties: PropertyInfo[];
  protectedProperties: PropertyInfo[];
  docsUrl: string;
}

export interface GroupInfo {
  name: string;
  description: string;
  classes: string[];
  source?: "enfusion" | "arma";
  enums?: EnumInfo[];
}

export interface HierarchyNode {
  name: string;
  children: string[];
}

export interface WikiPage {
  title: string;
  source: "enfusion" | "arma" | "bistudio-wiki";
  content: string;
  filename?: string;
  url?: string;
}
