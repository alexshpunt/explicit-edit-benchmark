/** Split accepted runs into bounded batches, using the newest runs in preview mode. */
export function runBatches<T>(runs: readonly T[], limit: number | null = null, size = 5) {
  const chosen = limit == null ? runs : runs.slice(-limit);
  const batches = [];
  for (let index = 0; index < chosen.length; index += size)
    batches.push(chosen.slice(index, index + size));
  return batches;
}
