export type PlainObject = Record<string, any>;

export interface ProjectConfig extends PlainObject {
  flows: { enabled: string[]; default: string };
  output: { root: string; guide: { dir: string; [key: string]: any }; design: { dir: string; [key: string]: any }; [key: string]: any };
}

export interface UserConfig extends PlainObject {
  resources?: PlainObject;
  flowResources?: PlainObject;
}

export interface FlowDefinition extends PlainObject {
  name: string;
  nodes: PlainObject[];
}
