import type { ExtractorHandle } from '../capture/contracts.js';
import type { Adapter } from '../normalize/types.js';
import type { Storage } from '../storage/interface.js';

export interface CaptureAdapterBinding {
  readonly enabled: boolean;
  start(storage: Storage): Promise<ExtractorHandle>;
}

/** How a provider is captured. Its configuration is spelled from the two
 * names here everywhere an operator meets it: `--[no-]capture-<toggle>` and
 * `--<directory>` on the command line, `ECHO_CONTEXT_CAPTURE_<TOGGLE>` and
 * `ECHO_CONTEXT_<DIRECTORY>` in the environment and the plist. */
export interface ProviderCapture {
  /** Lower priorities catch up first. */
  readonly startup_priority: number;
  readonly toggle: string;
  readonly directory: string;
  /** Where the provider keeps its sessions, under the user's home folder. */
  readonly default_directory: readonly string[];
  start(storage: Storage, directory: string): Promise<ExtractorHandle>;
}

/** Everything the core knows about one provider. */
export interface ProviderDefinition {
  /** The provider's one name: the `source_app` of its rows, its checkpoint
   * namespace and its health component. */
  readonly app: string;
  /** Reads the provider's stored rows. */
  readonly normalize: Adapter;
  /** Absent when the provider's history stays readable with no live capture. */
  readonly capture?: ProviderCapture;
}

export interface CaptureAdapterRegistration extends CaptureAdapterBinding {
  readonly app: string;
}
