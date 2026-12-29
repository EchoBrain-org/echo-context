import { jsonByteLength, utf8ByteLength } from './bytes.js';

function marker(elidedBytes: number): string {
  return `\n…[${elidedBytes} bytes elided]…\n`;
}

export interface ClipResult {
  value: string;
  /** Original bytes dropped. Zero when the input was within the cap. */
  bytes_elided: number;
}

function takeUtf8Prefix(value: string, byteBudget: number): string {
  let used = 0;
  let out = '';
  for (const char of value) {
    const bytes = utf8ByteLength(char);
    if (used + bytes > byteBudget) break;
    out += char;
    used += bytes;
  }
  return out;
}

function takeUtf8Suffix(value: string, byteBudget: number): string {
  const chars = Array.from(value);
  let used = 0;
  let out = '';
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const char = chars[i]!;
    const bytes = utf8ByteLength(char);
    if (used + bytes > byteBudget) break;
    out = char + out;
    used += bytes;
  }
  return out;
}

/** Head + tail clip. `cap` applies to retained source bytes; the marker is additive.
 *  Code points are never split. */
function clipString(s: string, cap: number): ClipResult {
  const originalBytes = utf8ByteLength(s);
  if (originalBytes <= cap) return { value: s, bytes_elided: 0 };
  const head = takeUtf8Prefix(s, Math.floor(cap / 2));
  const tail = takeUtf8Suffix(s, cap - utf8ByteLength(head));
  const bytes_elided = originalBytes - utf8ByteLength(head) - utf8ByteLength(tail);
  return { value: head + marker(bytes_elided) + tail, bytes_elided };
}

/** Clips to a serialized JSON budget; escapes and the marker count against it. */
export function clipJsonString(value: string, jsonBudget: number): ClipResult {
  if (jsonByteLength(value) <= jsonBudget) return { value, bytes_elided: 0 };
  for (let retainedBytes = jsonBudget; ; ) {
    const clipped = clipString(value, retainedBytes);
    const cost = jsonByteLength(clipped.value);
    if (cost <= jsonBudget || retainedBytes <= 16) return clipped;
    retainedBytes = Math.max(16, Math.floor((retainedBytes * jsonBudget) / cost));
  }
}

export interface FittedMetadata {
  metadata: Record<string, unknown>;
  /** Original bytes dropped. Zero when the input was within the budget. */
  bytes_elided: number;
}

/** Fits metadata to a serialized JSON budget. The largest strings anywhere inside it are
 *  replaced by an elision marker first, so structure and small values survive; whole
 *  top-level values become `{__elided: true, original_size: N}` only if that is not
 *  enough. Empty when even the placeholders do not fit. */
export function fitMetadata(
  metadata: Record<string, unknown>,
  jsonBudget: number,
): FittedMetadata {
  const originalBytes = jsonByteLength(metadata);
  if (originalBytes <= jsonBudget) return { metadata, bytes_elided: 0 };
  const out = structuredClone(metadata);
  let bytes = originalBytes;

  const strings: { holder: Record<string, unknown> | unknown[]; key: string | number; size: number }[] = [];
  const collect = (holder: Record<string, unknown> | unknown[]): void => {
    for (const [key, value] of Object.entries(holder)) {
      if (typeof value === 'string') {
        strings.push({ holder, key, size: jsonByteLength(value) });
      } else if (typeof value === 'object' && value !== null) {
        collect(value as Record<string, unknown> | unknown[]);
      }
    }
  };
  collect(out);
  strings.sort((a, b) => b.size - a.size);
  for (const { holder, key, size } of strings) {
    const replacement = marker(size).trim();
    const saved = size - jsonByteLength(replacement);
    if (saved <= 0) break;
    (holder as Record<string | number, unknown>)[key] = replacement;
    bytes -= saved;
    if (bytes <= jsonBudget) return { metadata: out, bytes_elided: originalBytes - bytes };
  }

  const bySize = Object.keys(out)
    .map((key) => ({ key, size: utf8ByteLength(JSON.stringify(out[key]) ?? '') }))
    .sort((a, b) => b.size - a.size || (a.key < b.key ? -1 : 1));
  for (const { key, size } of bySize) {
    const placeholder = { __elided: true, original_size: size };
    const saved = size - jsonByteLength(placeholder);
    if (saved <= 0) break;
    out[key] = placeholder;
    bytes -= saved;
    if (bytes <= jsonBudget) return { metadata: out, bytes_elided: originalBytes - bytes };
  }
  return { metadata: {}, bytes_elided: originalBytes };
}
