import type { EventId, Storage } from '../storage/interface.js';
import { createHash } from 'node:crypto';
import { _isAllowedPathIn } from './sources.js';
import {
  canonicalizeTimestamp,
  processCandidateWithPolicy,
  type CaptureSourcePolicy,
} from './pipeline-core.js';

export type PipelineRejectionReason = 'unknown_path' | 'malformed_event' | 'invalid_timestamp';

export type PipelineResult =
  | { accepted: true; id: EventId }
  | { accepted: false; reason: PipelineRejectionReason };

export { canonicalizeTimestamp };

export interface ExtractorFilesystemScope {
  /** Directory roots. Descendants and the root itself are accepted. */
  roots?: readonly string[];
}

/** A private fs-only source policy for one extractor instance: only files
 * under its own roots are accepted. */
export function createExtractorFilesystemPolicy(
  scope: ExtractorFilesystemScope,
): CaptureSourcePolicy<'unknown_path'> {
  const roots = [...(scope.roots ?? [])];
  return Object.freeze({
    validateSource(source: string) {
      if (!source.startsWith('fs:') || source.length <= 'fs:'.length) {
        return { accepted: false, reason: 'unknown_path' } as const;
      }
      const path = source.slice('fs:'.length);
      if (_isAllowedPathIn(path, roots)) {
        return { accepted: true, reason: 'allowlisted' } as const;
      }
      return { accepted: false, reason: 'unknown_path' } as const;
    },
  });
}

export function processExtractorCandidate(
  event: unknown,
  storage: Storage,
  policy: CaptureSourcePolicy<'unknown_path'>,
): Promise<PipelineResult> {
  return processCandidateWithPolicy(event, storage, policy);
}

/** `prefix` is the provider's, and is stored: an event's id comes from its key. */
export function captureDedupeKey(
  prefix: string,
  parts: readonly (string | number)[],
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex');
  return `${prefix}:${digest}`;
}
