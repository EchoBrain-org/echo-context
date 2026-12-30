import type { ExtractorHandle } from '../capture/contracts.js';
import type { AdapterRegistration } from '../normalize/types.js';
import type { Storage } from '../storage/interface.js';

export interface ContextAdapterIdentity {
  readonly adapter_id: string;
  readonly version: string;
}

/** The extractor owns the named durable checkpoint. */
export interface ContextCaptureDescriptor {
  readonly component_id: string;
  readonly checkpoint_namespace: string;
}

export interface CaptureAdapterBinding {
  readonly enabled: boolean;
  start(storage: Storage): Promise<ExtractorHandle>;
}

export interface ContextCaptureDefinition<Config>
  extends ContextCaptureDescriptor {
  /** Lower priorities catch up first. Values must be unique safe integers. */
  readonly startup_priority: number;
  configure(config: Config): CaptureAdapterBinding;
}

/** Capture is optional so migrated sources can remain readable without a
 * live provider integration. */
export interface ContextAdapterDefinition<Config = never> {
  readonly identity: ContextAdapterIdentity;
  readonly normalization: AdapterRegistration;
  readonly capture?: ContextCaptureDefinition<Config>;
}

export interface CaptureAdapterRegistration
  extends ContextCaptureDescriptor,
    CaptureAdapterBinding {
  readonly identity: ContextAdapterIdentity;
}
