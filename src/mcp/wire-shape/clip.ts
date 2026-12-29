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

/** Fits metadata to a serialized JSON budget by replacing its largest values with
 *  `{__elided: true, original_size: N}`. Empty when even the placeholders do not fit. */
export function fitMetadata(
  metadata: Record<string, unknown>,
  jsonBudget: number,
): FittedMetadata {
  const originalBytes = jsonByteLength(metadata);
  if (originalBytes <= jsonBudget) return { metadata, bytes_elided: 0 };
  const out: Record<string, unknown> = { ...metadata };
  let bytes = originalBytes;
  const bySize = Object.keys(metadata)
    .map((key) => ({ key, size: utf8ByteLength(JSON.stringify(metadata[key]) ?? '') }))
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
