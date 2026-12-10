const runs = new Map();
function key(root, args, index) {
  const designIndex = Math.max(args.indexOf('--design'), args.indexOf('--change'));
  return `${root}:${designIndex < 0 ? '' : args[designIndex + 1]}:${args[index + 1]}`;
}
export function submitWithRunId(root, args) {
  const index = args.indexOf('submit');
  if (index < 0 || args.includes('--run-id')) return args;
  const runId = runs.get(key(root, args, index));
  return runId ? [...args, '--run-id', runId] : args;
}
export function rememberRunId(root, args, result) {
  if (!result?.runId) return;
  const index = args.findIndex(arg => ['dispatch', 'rework', 'resume'].includes(arg));
  if (index >= 0) runs.set(key(root, args, index), result.runId);
}
