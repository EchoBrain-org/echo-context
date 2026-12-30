import type { CaptureEvent } from '../storage/interface.js';
import type { AdapterRegistration } from './types.js';
import type { NormalizedContextEvent } from './types.js';

export interface Normalizer {
  normalizeEvent(event: CaptureEvent): NormalizedContextEvent | null;
}

/** Core normalization never imports bundled adapters. */
export function createNormalizer(
  registry: readonly AdapterRegistration[],
): Normalizer {
  const registrations = Object.freeze([...registry]);

  function findAdapter(source: string): AdapterRegistration | null {
    for (const registration of registrations) {
      if (registration.matches(source)) return registration;
    }
    return null;
  }

  function normalizeEvent(event: CaptureEvent): NormalizedContextEvent | null {
    const registration = findAdapter(event.source);
    if (registration === null) return null;
    return registration.adapter(event);
  }

  return Object.freeze({ normalizeEvent });
}
