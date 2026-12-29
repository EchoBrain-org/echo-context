/** Canonicalize query-bound timestamps before lexicographic storage compares:
 * offset forms compare incorrectly against stored UTC `...Z` values. Naive
 * strings keep JS local-time parse semantics. */
export function canonicalizeTimestamp(s: string): string {
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new Error(`invalid timestamp: ${s}`);
  return d.toISOString();
}

/** Compare two timestamps by the instant they represent. Invalid values sort
 * after valid ones, then lexically. */
export function compareTimestampInstants(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  const leftValid = !Number.isNaN(leftMs);
  const rightValid = !Number.isNaN(rightMs);
  if (leftValid && rightValid) {
    if (leftMs < rightMs) return -1;
    if (leftMs > rightMs) return 1;
  } else if (leftValid !== rightValid) {
    return leftValid ? -1 : 1;
  }
  return left.localeCompare(right);
}
