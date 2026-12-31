import { sourceAppOf } from '../source-app.js';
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
  const adapters = new Map(registry.map((registration) => [registration.app, registration.adapter]));

  function normalizeEvent(event: CaptureEvent): NormalizedContextEvent | null {
    const app = sourceAppOf(event);
    return (app === undefined ? undefined : adapters.get(app))?.(event) ?? null;
  }

  return Object.freeze({ normalizeEvent });
}
