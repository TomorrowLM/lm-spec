import type { PlainObject } from './types.js';
import { deepMerge, isPlain } from './merge.js';

export const PROJECT_SETTINGS_PATH = '.spec/project.yaml';
export const LEGACY_PROJECT_SETTINGS_PATH = '.spec/variables.yaml';

/**
 * Normalize project settings from older init versions. Some versions wrapped the
 * complete project document in `variables`, recursively duplicating output/templates.
 * Keep custom variables under `variables`, and lift settings to the document root.
 */
export function normalizeProjectSettings(value: PlainObject): PlainObject {
  const result = deepMerge({}, value);
  const variableLayers: PlainObject[] = [];
  const outputLayers: PlainObject[] = [];
  const templateLayers: PlainObject[] = [];
  let layer: unknown = result.variables;

  // Bound the walk so malformed YAML cannot create unbounded normalization work.
  for (let depth = 0; depth < 32 && isPlain(layer); depth++) {
    const customVariables: PlainObject = {};
    for (const [key, entry] of Object.entries(layer)) {
      if (!['version', 'variables', 'output', 'templates'].includes(key)) customVariables[key] = entry;
    }
    variableLayers.push(customVariables);
    if (isPlain(layer.output)) outputLayers.push(layer.output);
    if (isPlain(layer.templates)) templateLayers.push(layer.templates);
    layer = layer.variables;
  }

  let variables: PlainObject = {};
  let nestedOutput: PlainObject = {};
  let nestedTemplates: PlainObject = {};
  for (let index = variableLayers.length - 1; index >= 0; index--) {
    variables = deepMerge(variables, variableLayers[index]);
    if (outputLayers[index]) nestedOutput = deepMerge(nestedOutput, outputLayers[index]);
    if (templateLayers[index]) nestedTemplates = deepMerge(nestedTemplates, templateLayers[index]);
  }

  result.variables = variables;
  result.output = deepMerge(nestedOutput, isPlain(result.output) ? result.output : {});
  result.templates = deepMerge(nestedTemplates, isPlain(result.templates) ? result.templates : {});
  if (isPlain(result.output.design)) delete result.output.design.specDir;
  return result;
}

/** Merge older config, legacy variables.yaml and current project.yaml in precedence order. */
export function mergeProjectSettings(...sources: PlainObject[]): PlainObject {
  return sources.reduce((merged, source) => deepMerge(merged, normalizeProjectSettings(source)), {});
}
