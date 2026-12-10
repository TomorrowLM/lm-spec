/** DSH 的 !!js 标量是宿主表达式；lm-spec 只按原始文本读取，绝不执行。 */
export const dshYamlOptions = {
  customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string): string => value }],
};
