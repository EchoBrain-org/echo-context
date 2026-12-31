import { projectOfRow } from '../../project-identity.js';
import type { CaptureEvent } from '../../storage/interface.js';
import type { Adapter, NormalizedContextEvent } from '../types.js';
import { buildProvenance, getString } from './_shared.js';

/** A commit is in the project of its repository, which an older row names
 * only in its source. It belongs to no thread. */
export const adaptGit: Adapter = (event: CaptureEvent): NormalizedContextEvent => {
  const repoRoot =
    getString(event.metadata, 'repo_root') ??
    (event.source.startsWith('git:') ? event.source.slice('git:'.length) : undefined);
  const out: NormalizedContextEvent = {
    id: event.id,
    time: { occurred_at: event.timestamp },
    source: { app: 'git', raw_pointer: event.source },
    provenance: buildProvenance(event),
  };
  const project = projectOfRow(event.metadata, repoRoot);
  if (project !== undefined) out.project = project;
  return out;
};
