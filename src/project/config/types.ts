export type PlainObject = Record<string, any>;
export type FeatureMode = 'page' | 'module';

export interface ProjectConfig extends PlainObject {
  flows: { enabled: string[]; default: string };
  features?: { mode: FeatureMode; [key: string]: any };
  output: { root: string; features: { dir: string; [key: string]: any }; design: { dir: string; [key: string]: any }; [key: string]: any };
}

export interface UserConfig extends PlainObject {
  features?: { mode: FeatureMode };
  resources?: PlainObject;
  flowResources?: PlainObject;
}

export interface FlowDefinition extends PlainObject {
  name: string;
  nodes: PlainObject[];
}
