import { projectOfRow } from '../../project-identity.js';
import type { CaptureEvent } from '../../storage/interface.js';
import {
  conversationArtifact,
  fileArtifact,
  normalizeRemoteUrl,
  workspaceArtifact,
} from '../artifacts.js';
import type { Adapter, ArtifactRef, NormalizedContextEvent } from '../types.js';
import {
  buildAssistant,
  buildConversation,
  buildInitiatorActor,
  buildProvenance,
  buildRepoArtifact,
  extractOpenLoopHints,
  fail,
  getBoolean,
  getNumber,
  getString,
  getStringArray,
  tryParseTurnPair,
} from './_shared.js';

/** Where one provider's rows keep the facts every coding session has. */
export interface CodingSessionFields {
  /** The directory the turn ran in. */
  observedRoot: string | undefined;
  originUrl: string | undefined;
  model: string | undefined;
  modelProvider: string;
  /** Provider settings worth carrying, in the order they are reported. */
  ambient: Record<string, string>;
}

export interface CodingSessionReader {
  /** The provider's app name, which is also its conversation provider. */
  app: string;
  version: string;
  /** The provider's name in an error about one of its rows. */
  label: string;
  read(metadata: Record<string, unknown> | undefined): CodingSessionFields;
}

/** Turns one stored coding-session turn into an atom. A provider differs only
 * in where its rows keep a few facts, which its reader knows. */
export function codingSessionAdapter(reader: CodingSessionReader): Adapter {
  return (event: CaptureEvent): NormalizedContextEvent | null => {
    // The app also stores rows that are not turns: raw file notifications and
    // fragments of oversized records.
    const pair = tryParseTurnPair(event.content);
    if (pair === null) return null;

    const meta = event.metadata;
    const session_id = getString(meta, 'session_id');
    if (session_id === undefined) {
      fail(event, `${reader.label}: missing metadata.session_id`);
    }
    const fields = reader.read(meta);
    const canonicalRoot = getString(meta, 'canonical_root');
    const workspace = canonicalRoot !== undefined ? workspaceArtifact(canonicalRoot) : null;
    const repo = workspace === null ? buildRepoArtifact(fields.observedRoot, fields.originUrl) : null;
    const scopeId = workspace !== null ? `workspace:${workspace.id}` : (repo?.id ?? null);
    const fileRoot = workspace !== null ? canonicalRoot : fields.observedRoot;
    const artifacts: ArtifactRef[] = [conversationArtifact(reader.app, session_id)];
    if (workspace !== null) artifacts.push(workspace);
    else if (repo !== null) artifacts.push(repo.artifact);
    for (const path of getStringArray(meta, 'files_referenced') ?? []) {
      artifacts.push(fileArtifact(scopeId, path, fileRoot));
    }

    const ambient: Record<string, string> = {
      ...(getBoolean(meta, 'had_tool_use') === true ? { had_tool_use: 'true' } : {}),
      ...fields.ambient,
      ...(fields.originUrl !== undefined ? { git_alias: normalizeRemoteUrl(fields.originUrl) } : {}),
    };

    const observedAt = getString(meta, 'observed_at');
    const out: NormalizedContextEvent = {
      schema_version: 1,
      id: event.id,
      time: {
        occurred_at: getString(meta, 'occurred_at') ?? event.timestamp,
        ...(observedAt !== undefined ? { observed_at: observedAt } : {}),
      },
      source: { app: reader.app, surface: 'jsonl', raw_pointer: event.source },
      actors: [buildInitiatorActor(meta), buildAssistant(fields.model, fields.modelProvider)],
      action: { kind: 'message', input: pair.user, output: pair.assistant },
      artifacts,
      provenance: buildProvenance(event, reader.version),
      conversation: buildConversation(session_id, getNumber(meta, 'turn_index'), reader.app, meta),
    };
    if (Object.keys(ambient).length > 0) out.context = { ambient };
    const project = projectOfRow(meta, fields.observedRoot);
    if (project !== undefined) out.project = project;
    const hints = extractOpenLoopHints(pair.user, pair.assistant);
    if (hints.length > 0) out.open_loop_hints = hints;
    return out;
  };
}

/** The named string fields of `record` that are present, in the given order. */
export function presentStrings(
  record: Record<string, unknown> | undefined,
  fields: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, key] of Object.entries(fields)) {
    const value = getString(record, key);
    if (value !== undefined) out[name] = value;
  }
  return out;
}
