/** UTF-8 byte size of the exact JSON payload emitted on the wire. */
export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/** Largest `n` in `[0, max]` for which `fits(n)` holds, given that a smaller `n` fits
 *  whenever a larger one does. `fits(0)` is assumed. */
export function largestFitting(max: number, fits: (n: number) => boolean): number {
  if (max <= 0 || fits(max)) return Math.max(max, 0);
  let lo = 0;
  let hi = max;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}
