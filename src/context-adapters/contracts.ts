import type { ExtractorHandle } from '../capture/contracts.js';
import type { Adapter } from '../normalize/types.js';
import type { Storage } from '../storage/interface.js';

export interface CaptureAdapterBinding {
  readonly enabled: boolean;
  start(storage: Storage): Promise<ExtractorHandle>;
}

export interface ProviderCapture<Config> {
  /** Lower priorities catch up first. */
  readonly startup_priority: number;
  configure(config: Config): CaptureAdapterBinding;
}

/** Everything the core knows about one provider. */
export interface ProviderDefinition<Config = never> {
  /** The provider's one name: the `source_app` of its rows, its checkpoint
   * namespace and its health component. */
  readonly app: string;
  /** Reads the provider's stored rows. */
  readonly normalize: Adapter;
  /** Absent when the provider's history stays readable with no live capture. */
  readonly capture?: ProviderCapture<Config>;
}

export interface CaptureAdapterRegistration extends CaptureAdapterBinding {
  readonly app: string;
}
