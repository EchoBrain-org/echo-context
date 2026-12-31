import { createNormalizer } from '../normalize/index.js';
import { getNormalizationAdapterRegistry } from './registry.js';

const normalizer = createNormalizer(getNormalizationAdapterRegistry());

export const normalizeEvent = normalizer.normalizeEvent;
