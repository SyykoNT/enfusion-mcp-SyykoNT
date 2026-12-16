export interface RecipeOverrideComponent {
  type: string;
  properties?: Record<string, string>;
  comment?: string;
}

export interface RecipeVariant {
  name: string;
  description: string;
  defaultParent?: string;
  subdirectory?: string;
  overrideComponents?: RecipeOverrideComponent[];
  postCreateNotes?: string[];
}

export interface PrefabRecipe {
  id: string;
  name: string;
  description: string;
  entityType: string;
  subdirectory: string;
  defaultParent: string;
  overrideComponents: RecipeOverrideComponent[];
  variants?: RecipeVariant[];
  postCreateNotes: string[];
}
