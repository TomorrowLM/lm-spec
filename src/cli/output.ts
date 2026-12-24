/** Serialize CLI results without sending presentation whitespace to command consumers. */
export function formatCliOutput(value: unknown, pretty = false): string {
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, pretty ? 2 : undefined) ?? 'undefined';
}
