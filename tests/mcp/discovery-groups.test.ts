import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildDiscoveryGroups,
  type DiscoveryGroupBy,
  type DiscoveryGroupModel,
} from '../../src/mcp/internal/discovery-groups.js';
import type { ConversationRef, NormalizedContextEvent } from '../../src/normalize/types.js';

interface RowSpec {
  id: string;
  at: string;
  /** The row's stored timestamp, where it differs from `at`. */
  stored?: string;
  app?: string;
  /** Workspace root; omitted for a row that stored no project. */
  root?: string;
  conversation?: ConversationRef;
  output?: string;
}

function row(spec: RowSpec): NormalizedContextEvent {
  const app = spec.app ?? spec.conversation?.provider ?? 'git';
  return {
    id: spec.id,
    time: { occurred_at: spec.at, ...(spec.stored !== undefined ? { stored_at: spec.stored } : {}) },
    source: { app, raw_pointer: `fixture:${spec.id}` },
    ...(spec.output !== undefined ? { assistant_text: spec.output } : {}),
    provenance: { raw_payload_hash: spec.id },
    ...(spec.conversation !== undefined ? { conversation: spec.conversation } : {}),
    ...(spec.root !== undefined
      ? { project: { key: `local:workspace:${spec.root}`, canonical_root: spec.root } }
      : {}),
  };
}

function thread(
  provider: string,
  root: string,
  extra: Partial<ConversationRef> = {},
): ConversationRef {
  return {
    provider,
    session_id: root,
    thread_id: root,
    root_thread_id: root,
    initiator: 'human',
    ...extra,
  };
}

const members = (groups: readonly DiscoveryGroupModel[]): string[][] =>
  groups.map((group) => [...group.member_order].sort());

const VIEWS: readonly DiscoveryGroupBy[] = ['project', 'thread'];

/** One of everything the ledger holds: threads with sub-agents, the same id under two
 * apps, a session with and without its project, commits, notes, and bare rows. */
function mixedWindow(): NormalizedContextEvent[] {
  const A = '/work/a';
  const B = '/work/b';
  return [
    row({ id: 'a-root-1', at: '2026-07-01T10:00:00.000Z', root: A, conversation: thread('codex', 'r1') }),
    row({
      id: 'a-child-1',
      at: '2026-07-01T10:05:00.000Z',
      root: A,
      conversation: thread('codex', 'r1', {
        session_id: 'child',
        thread_id: 'child',
        initiator: 'agent',
      }),
    }),
    row({ id: 'a-claude-1', at: '2026-07-01T10:10:00.000Z', root: A, conversation: thread('claude_code', 'r1') }),
    row({ id: 'b-root-1', at: '2026-07-01T10:20:00.000Z', root: B, conversation: thread('codex', 'r1') }),
    row({ id: 'bare-session', at: '2026-07-01T10:30:00.000Z', conversation: thread('codex', 'r1') }),
    row({ id: 'a-commit-1', at: '2026-07-01T10:40:00.000Z', root: A, app: 'git' }),
    row({ id: 'a-commit-2', at: '2026-07-01T10:45:00.000Z', root: A, app: 'git' }),
    row({ id: 'b-commit-1', at: '2026-07-01T10:50:00.000Z', root: B, app: 'git' }),
    row({ id: 'note-1', at: '2026-07-01T11:00:00.000Z', app: 'granola' }),
    row({ id: 'note-2', at: '2026-07-01T11:05:00.000Z', app: 'granola' }),
    row({
      id: 'cursor-1',
      at: '2026-07-01T11:10:00.000Z',
      conversation: { provider: 'cursor', session_id: 'composer-1' },
    }),
  ];
}

describe('discovery groups', () => {
  it('lists every row of a window under exactly one group, in each view', () => {
    const atoms = mixedWindow();
    for (const view of VIEWS) {
      const listed = buildDiscoveryGroups(atoms, view, 1).flatMap((group) => group.member_order);
      expect([view, [...listed].sort()]).toEqual([view, atoms.map((atom) => atom.id).sort()]);
    }
  });

  it('groups by the thread each row stored: per project and app, a root with its sub-agents', () => {
    expect(members(buildDiscoveryGroups(mixedWindow(), 'thread', 1))).toEqual([
      ['cursor-1'],
      ['note-1', 'note-2'],
      ['b-commit-1'],
      ['a-commit-1', 'a-commit-2'],
      ['bare-session'],
      ['b-root-1'],
      ['a-claude-1'],
      ['a-child-1', 'a-root-1'],
    ]);
  });

  it('groups by the project each row stored, and counts the thread groups inside it', () => {
    const groups = buildDiscoveryGroups(mixedWindow(), 'project', 1);
    expect(members(groups)).toEqual([
      ['bare-session', 'cursor-1', 'note-1', 'note-2'],
      ['b-commit-1', 'b-root-1'],
      ['a-child-1', 'a-claude-1', 'a-commit-1', 'a-commit-2', 'a-root-1'],
    ]);
    expect(groups.map((group) => [group.wire.project_key, group.wire.thread_count])).toEqual([
      [null, 3],
      ['local:workspace:/work/b', 2],
      ['local:workspace:/work/a', 3],
    ]);
    expect(groups.map((group) => group.wire.repo_path)).toEqual([null, '/work/b', '/work/a']);
  });

  it('marks a group that has no stored thread or project as a fallback, and names the rest', () => {
    const groups = buildDiscoveryGroups(mixedWindow(), 'thread', 1);
    const byMember = (id: string) => groups.find((group) => group.member_order.includes(id))!.wire;
    expect(byMember('a-root-1')).toMatchObject({
      identity_quality: 'canonical',
      provider: 'codex',
      root_thread_id: 'r1',
      project_key: 'local:workspace:/work/a',
    });
    expect(byMember('a-commit-1')).toMatchObject({
      identity_quality: 'fallback',
      project_key: 'local:workspace:/work/a',
      source_breakdown: { git: 2 },
    });
    expect(byMember('a-commit-1')).not.toHaveProperty('provider');
    expect(byMember('note-1')).toMatchObject({ identity_quality: 'fallback', project_key: null });
    expect(byMember('cursor-1')).toMatchObject({ identity_quality: 'fallback', provider: 'cursor' });
  });

  it('orders groups by their newest row and never by what the rows say', () => {
    const plain = mixedWindow();
    // The same rows with every text replaced: questions, TODOs, long answers.
    const loud = plain.map((atom, index) => ({
      ...atom,
      assistant_text: index % 3 === 0 ? 'TODO: shall I come back to this?' : 'x'.repeat(5_000),
    }));
    for (const view of VIEWS) {
      const order = (atoms: NormalizedContextEvent[]): string[] =>
        buildDiscoveryGroups(atoms, view, 3).map((group) => group.wire.group_id);
      expect(order(loud)).toEqual(order(plain));
      expect(order([...plain].reverse())).toEqual(order(plain));
      const newest = buildDiscoveryGroups(plain, view, 3).map((group) => group.wire.time_range.to);
      expect(newest).toEqual([...newest].sort().reverse());
    }
  });

  it('previews the newest row of each app first, then the newest rows', () => {
    const [group] = buildDiscoveryGroups(mixedWindow(), 'project', 3).slice(-1);
    expect(group!.wire.representative_atom_ids).toEqual(['a-commit-2', 'a-claude-1', 'a-child-1']);
    expect(group!.member_order).toEqual([
      'a-commit-2',
      'a-claude-1',
      'a-child-1',
      'a-commit-1',
      'a-root-1',
    ]);
  });

  it('reports a time range by instant, whatever offsets the rows were written with', () => {
    const [group] = buildDiscoveryGroups(
      [
        row({ id: 'late-clock', at: '2026-07-01T23:00:00.000-07:00', root: '/w', conversation: thread('codex', 't') }),
        row({ id: 'early-clock', at: '2026-07-02T05:00:00.000Z', root: '/w', conversation: thread('codex', 't') }),
      ],
      'thread',
      1,
    );
    expect(group!.wire.time_range).toEqual({
      from: '2026-07-02T05:00:00.000Z',
      to: '2026-07-01T23:00:00.000-07:00',
    });
    expect(group!.wire.representative_atom_ids).toEqual(['late-clock']);
  });
});

describe('the unanswered question of a thread', () => {
  const T = thread('claude_code', 'q');
  const turn = (id: string, minute: number, output: string, conversation = T): NormalizedContextEvent =>
    row({
      id,
      at: `2026-07-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
      root: '/work/q',
      conversation,
      output,
    });
  const field = (atoms: NormalizedContextEvent[], view: DiscoveryGroupBy = 'thread') =>
    buildDiscoveryGroups(atoms, view, 1).map((group) => group.wire.unanswered_question_atom_id);

  it('names the last turn a person started when the assistant ends it on a question', () => {
    expect(field([turn('one', 1, 'Done.'), turn('two', 2, 'Which branch should I use?\n')])).toEqual([
      'two',
    ]);
  });

  it('is absent once the person has taken another turn in that thread', () => {
    expect(
      field([turn('asked', 1, 'Which branch should I use?'), turn('answered', 2, 'Using main.')]),
    ).toEqual([undefined]);
  });

  it('is not answered by a sub-agent, nor by another thread', () => {
    const child = thread('claude_code', 'q', {
      session_id: 'sub',
      thread_id: 'sub',
      initiator: 'agent',
    });
    expect(
      field([
        turn('asked', 1, 'Which branch should I use?'),
        turn('agent-work', 2, 'Searched the repo.', child),
        turn('elsewhere', 3, 'Done.', thread('claude_code', 'other')),
      ]),
    ).toEqual([undefined, 'asked']);
  });

  it('is read from the last text only: words like TODO or "follow up" are not a question', () => {
    expect(
      field([turn('words', 1, 'TODO: follow up later. Is this right? I will come back to it.')]),
    ).toEqual([undefined]);
  });

  it('is a thread fact: project groups and rows without a thread carry none', () => {
    const atoms = [
      turn('asked', 1, 'Which branch should I use?'),
      row({ id: 'commit', at: '2026-07-01T10:02:00.000Z', root: '/work/q', app: 'git', output: 'why?' }),
    ];
    expect(field(atoms, 'project')).toEqual([undefined]);
    expect(field(atoms)).toEqual([undefined, 'asked']);
  });

  it('is the same for a long reply stored as parts, whichever id each part has', () => {
    // Parts of one record share its time; only the stored timestamp orders them.
    const answers = Array.from({ length: 8 }, (_, i) => {
      const hash = (part: string) => createHash('sha256').update(`${part}-${i}`).digest('hex');
      const T8 = thread('claude_code', `parts-${i}`, {
        logical_turn_id: `turn-${i}`,
        observation_kind: 'original',
      });
      const part = (id: string, second: number, output: string): NormalizedContextEvent =>
        row({
          id,
          at: '2026-07-01T10:01:00.000Z',
          stored: `2026-07-01T10:01:0${second}.000Z`,
          root: '/work/q',
          conversation: T8,
          output,
        });
      const end = hash('end');
      return field([part(hash('long'), 1, 'long text'), part(end, 2, 'end. Shall I?')])[0] === end;
    });
    expect(answers).toEqual(Array.from({ length: 8 }, () => true));
  });

  it('is the same for one turn stored as one row or with its tool calls in a later segment', () => {
    const one = thread('claude_code', 'q', { logical_turn_id: 'turn-1', observation_kind: 'original' });
    expect(field([turn('whole', 1, 'Shall I?', one)])).toEqual(['whole']);
    expect(field([turn('text', 1, 'Shall I?', one), turn('tools', 2, '', one)])).toEqual(['text']);
    // A later turn by the person that only ran tools is still their last turn.
    expect(field([turn('text', 1, 'Shall I?'), turn('next', 2, '')])).toEqual([undefined]);
  });

  it('is absent where the last turn is not known to be a person\'s', () => {
    // Rows from earlier releases carry no initiator.
    const unmarked = thread('claude_code', 'q');
    delete unmarked.initiator;
    for (const conversation of [unmarked, { ...T, initiator: 'unknown' as const }]) {
      expect(
        field([turn('done', 1, 'Done.'), turn('asked', 2, 'Need anything else?', conversation)]),
      ).toEqual([undefined]);
    }
  });

  it('does not move the group', () => {
    const quiet = [turn('older', 1, 'Should I continue?'), turn('newer', 2, 'Done.', thread('claude_code', 'n'))];
    expect(members(buildDiscoveryGroups(quiet, 'thread', 1))).toEqual([['newer'], ['older']]);
  });
});
