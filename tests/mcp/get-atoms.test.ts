import { describe, expect, it } from 'vitest';
import { getAtoms, GET_ATOMS_MAX_IDS } from '../../src/mcp/tools/get-atoms.js';
import { RESULT_BYTE_CEILING } from '../../src/mcp/wire-shape/caps.js';
import { TestStorage } from '../fixtures/storage.js';
import type { CaptureEvent } from '../../src/storage/interface.js';

function evShape(
  i: number,
  overrides: Partial<Omit<CaptureEvent, 'id'>> = {},
): Omit<CaptureEvent, 'id'> {
  return {
    source: `fs:/tmp/sess-${i}.jsonl`,
    timestamp: `2026-05-09T10:${i.toString().padStart(2, '0')}:00.000Z`,
    content: `turn ${i} body`,
    metadata: { session_id: `sess-${i}`, turn_index: i },
    ...overrides,
  };
}

// A whole turn large enough that a handful fill one result page.
const PAGE_FILLING_BODY = 'b'.repeat(16_000);

describe('get_atoms', () => {
  it('returns atoms in REQUESTED ORDER, regardless of insertion order', async () => {
    const store = new TestStorage();
    const id1 = await store.append(evShape(1));
    const id2 = await store.append(evShape(2));
    const id3 = await store.append(evShape(3));

    const r = await getAtoms(store, { atom_ids: [id3, id1, id2] });
    expect(r.atoms.map((a) => a.id)).toEqual([id3, id1, id2]);
    expect(r.atoms_missing_ids).toEqual([]);
    expect(r.atoms_deferred).toBe(0);
  });

  it('missing IDs are reported in atoms_missing_ids (in requested order)', async () => {
    const store = new TestStorage();
    const id1 = await store.append(evShape(1));
    const fakeId = '00000000-0000-0000-0000-000000000000';

    const r = await getAtoms(store, { atom_ids: [fakeId, id1] });
    expect(r.atoms.map((a) => a.id)).toEqual([id1]);
    expect(r.atoms_missing).toBe(1);
    expect(r.atoms_missing_ids).toEqual([fakeId]);
  });

  it('a turn that fits one result is verbatim, alone or first on a shared page', async () => {
    const store = new TestStorage();
    const body = 'v'.repeat(70_000);
    const id = await store.append(evShape(1, { content: body }));
    const other = await store.append(evShape(2));

    for (const atom_ids of [[id], [id, other]]) {
      const r = await getAtoms(store, { atom_ids });
      expect(r.atoms[0]?.content).toBe(body);
      expect(r.atoms[0]?.truncations).toEqual([]);
      expect(r.atoms[0]?.content_bytes_elided).toBeUndefined();
      expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
    }
  });

  it('a single turn larger than one result stays clipped, bounded, and points at its source', async () => {
    const store = new TestStorage();
    const id = await store.append(evShape(1, { content: 'w'.repeat(200_000) }));

    const solo = await getAtoms(store, { atom_ids: [id] });
    expect(solo.atoms).toHaveLength(1);
    expect(solo.atoms[0]?.truncations).toContain('content');
    expect(solo.atoms[0]?.content_bytes_elided).toBeGreaterThan(0);
    expect(solo.atoms[0]?.source).toBeTruthy();
    expect(solo.next_cursor).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(solo), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
  });

  // Sizes on both sides of the per-turn budget (64,000) and the result
  // ceiling (80,000); escape-heavy text costs two wire bytes per character.
  const BODIES: Array<[string, string]> = [60_000, 79_000, 80_000, 90_000, 110_000, 200_000].flatMap(
    (n): Array<[string, string]> => [
      [`${n} plain`, 'p'.repeat(n)],
      [`${n} escape-heavy`, '\\'.repeat(n)],
    ],
  );

  it.each(BODIES)('a single requested ID is never lost: %s', async (_label, body) => {
    const store = new TestStorage();
    const id = await store.append(evShape(1, { content: body }));
    for (const fields of [undefined, ['content']]) {
      const solo = await getAtoms(store, { atom_ids: [id], fields });
      const size = Buffer.byteLength(JSON.stringify(solo), 'utf8');
      expect(size).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
      expect(solo.atoms.map((a) => a.id)).toEqual([id]);
      const atom = solo.atoms[0]!;
      if (atom.truncations.includes('content')) {
        expect(atom.content_bytes_elided).toBeGreaterThan(0);
        expect(size).toBeGreaterThan(RESULT_BYTE_CEILING - 1_024);
      } else {
        expect(atom.content).toBe(body);
      }
    }
  });

  it.each(BODIES)('a multi-ID page never loses a turn silently: %s', async (_label, body) => {
    const store = new TestStorage();
    const ids = [
      await store.append(evShape(1)),
      await store.append(evShape(2, { content: body })),
      await store.append(evShape(3)),
    ];
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await getAtoms(store, { atom_ids: ids, cursor });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(
        RESULT_BYTE_CEILING,
      );
      expect(page.atoms.length).toBeGreaterThan(0);
      for (const atom of page.atoms) {
        seen.push(atom.id);
        if (atom.content !== (atom.id === ids[1] ? body : atom.content)) {
          expect(atom.truncations).toContain('content');
          expect(Buffer.byteLength(JSON.stringify(atom.content), 'utf8')).toBeGreaterThan(63_000);
        }
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen).toEqual(ids);
  });

  it('the first turn of a page is clipped to the room left by the missing IDs, never dropped', async () => {
    const store = new TestStorage();
    const metadata = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`k${i}`, 'm'.repeat(90)]),
    );
    const id = await store.append(evShape(1, { content: 'c'.repeat(70_000), metadata }));
    const missing = Array.from({ length: 49 }, (_, i) => String(i).padStart(128, 'z'));
    for (const atom_ids of [[id, ...missing], [...missing, id]]) {
      const page = await getAtoms(store, { atom_ids });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(
        RESULT_BYTE_CEILING,
      );
      expect(page.atoms.map((a) => a.id)).toEqual([id]);
      expect(page.atoms[0]!.truncations).toContain('content');
      expect(
        Buffer.byteLength(JSON.stringify(page.atoms[0]!.content), 'utf8'),
      ).toBeGreaterThan(55_000);
      expect(page.next_cursor).toBeNull();
    }
  });

  it('truncations is always present (empty when nothing clipped)', async () => {
    const store = new TestStorage();
    const id1 = await store.append(evShape(1));
    const r = await getAtoms(store, { atom_ids: [id1] });
    expect(r.atoms[0]!.truncations).toEqual([]);
  });

  it('returns a turn whole when it fits a page; clips only a turn too large for one page', async () => {
    const store = new TestStorage();
    const whole = 'HEAD_' + 'x'.repeat(50_000) + '_TAIL';
    const fits = await store.append(evShape(1, { content: whole }));
    const tooLarge = await store.append(
      evShape(2, { content: 'HEAD_' + 'x'.repeat(200_000) + '_TAIL' }),
    );
    const r = await getAtoms(store, { atom_ids: [fits] });
    expect(r.atoms[0]!.content).toBe(whole);
    expect(r.atoms[0]!.truncations).toEqual([]);
    const clipped = await getAtoms(store, { atom_ids: [tooLarge] });
    expect(clipped.atoms[0]!.truncations).toContain('content');
    expect(clipped.atoms[0]!.content_bytes_elided).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(clipped), 'utf8')).toBeLessThanOrEqual(
      RESULT_BYTE_CEILING,
    );
  });

  it('returns metadata as stored: tool_calls, large values and every key', async () => {
    const store = new TestStorage();
    const metadata = {
      session_id: 'abc',
      tool_calls: Array.from({ length: 10 }, (_, i) => ({
        name: 'Bash',
        args: 'a'.repeat(2_000),
        output: 'b'.repeat(1_000),
        call_id: `call_${i}`,
      })),
      ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`key_${i}`, 'small'])),
    };
    const id1 = await store.append(evShape(1, { metadata }));
    const r = await getAtoms(store, { atom_ids: [id1] });
    expect(r.atoms[0]!.metadata).toEqual(metadata);
    expect(r.atoms[0]!.truncations).toEqual([]);
    expect(r.atoms[0]!.metadata_bytes_elided).toBeUndefined();
  });

  it('one atom with a ~300 KB tool output in metadata.tool_calls stays under the ceiling and marks the clip', async () => {
    const store = new TestStorage();
    const id1 = await store.append(
      evShape(1, {
        content: 'ran the build',
        metadata: {
          session_id: 'abc',
          repo_root: '/repo',
          tool_calls: [{ name: 'Bash', args: 'npm run build', output: 'o'.repeat(300_000) }],
        },
      }),
    );

    for (const fields of [undefined, ['metadata']]) {
      const r = await getAtoms(store, { atom_ids: [id1], ...(fields ? { fields } : {}) });
      expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
      const atom = r.atoms[0]!;
      expect(atom.metadata).toEqual({
        session_id: 'abc',
        repo_root: '/repo',
        tool_calls: [{ name: 'Bash', args: 'npm run build', output: '…[300002 bytes elided]…' }],
      });
      expect(atom.metadata_bytes_elided).toBeGreaterThan(299_000);
      expect(atom.truncations).toContain('metadata');
      expect(r.next_cursor).toBeNull();
    }
    const whole = await getAtoms(store, { atom_ids: [id1], fields: ['content'] });
    expect(whole.atoms[0]!.content).toBe('ran the build');
  });

  it('an atom whose metadata is larger than one result keeps its small keys; fields gives content the whole result', async () => {
    const store = new TestStorage();
    const body = 'c'.repeat(60_000);
    const id1 = await store.append(
      evShape(1, {
        content: body,
        metadata: { session_id: 'abc', tool_calls: [{ name: 'Bash', output: 'o'.repeat(120_000) }] },
      }),
    );

    const r = await getAtoms(store, { atom_ids: [id1] });
    expect(r.atoms[0]!.metadata!['session_id']).toBe('abc');
    expect(r.atoms[0]!.metadata!['tool_calls']).toEqual([
      { name: 'Bash', output: '…[120002 bytes elided]…' },
    ]);
    expect(r.atoms[0]!.metadata_bytes_elided).toBeGreaterThan(100_000);
    expect(r.atoms[0]!.truncations).toEqual(['metadata']);
    expect(r.atoms[0]!.content).toBe(body);
    expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);

    const contentOnly = await getAtoms(store, { atom_ids: [id1], fields: ['content'] });
    expect(contentOnly.atoms[0]!.content).toBe(body);
    expect(contentOnly.atoms[0]!.truncations).toEqual(['fields_omitted']);
  });

  it('fields[] projection narrows atoms + emits "fields_omitted" in truncations', async () => {
    const store = new TestStorage();
    const id1 = await store.append(evShape(1, { metadata: { session_id: 'abc' } }));
    const r = await getAtoms(store, { atom_ids: [id1], fields: ['content'] });
    expect(r.atoms[0]!.content).toBeDefined();
    expect(r.atoms[0]!.metadata).toBeUndefined();
    expect(r.atoms[0]!.truncations).toContain('fields_omitted');
  });

  it('rejects empty atom_ids', async () => {
    const store = new TestStorage();
    await expect(getAtoms(store, { atom_ids: [] })).rejects.toThrow(/non-empty/);
  });

  it('rejects atom_ids > MAX', async () => {
    const store = new TestStorage();
    const ids = Array.from({ length: GET_ATOMS_MAX_IDS + 1 }, (_, i) => `id-${i}`);
    await expect(getAtoms(store, { atom_ids: ids })).rejects.toThrow(/max/);
  });

  it('deterministic prefix-drop on response budget overflow — drops the overflow atom AND every remaining requested ID (NOT a hole in the middle)', async () => {
    const store = new TestStorage();
    // 50 whole turns of ~16KB each, so the running envelope crosses the ceiling
    // somewhere in the middle.
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = await store.append(
        evShape(i, {
          content: PAGE_FILLING_BODY,
          metadata: {
            session_id: `s${i}`,
            tool_calls: Array.from({ length: 30 }, () => ({
              name: 'Bash',
              args: 'x'.repeat(2_000),
              output: 'y'.repeat(1_000),
            })),
          },
        }),
      );
      ids.push(id);
    }

    const r = await getAtoms(store, { atom_ids: ids });

    expect(r.atoms.length).toBeGreaterThan(0);
    expect(r.atoms.length).toBeLessThan(50);
    expect(r.atoms_deferred).toBe(50 - r.atoms.length);
    expect(r.atoms.map((atom) => atom.id)).toEqual(ids.slice(0, r.atoms.length));
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
  });

  it('next_cursor recovers every byte-budget-deferred atom exactly once', async () => {
    const store = new TestStorage();
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) {
      ids.push(
        await store.append(
          evShape(i, {
            content: PAGE_FILLING_BODY,
            metadata: {
              session_id: `s${i}`,
              tool_calls: Array.from({ length: 30 }, () => ({
                name: 'Bash',
                args: 'x'.repeat(2_000),
                output: 'y'.repeat(1_000),
              })),
            },
          }),
        ),
      );
    }

    const recovered: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await getAtoms(store, {
        atom_ids: ids,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
      expect(page.atoms_missing).toBe(0);
      recovered.push(...page.atoms.map((atom) => atom.id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);

    expect(recovered).toEqual(ids);
    expect(new Set(recovered).size).toBe(ids.length);
  });

  it('keeps later atoms reachable after an escape-heavy source descriptor', async () => {
    const store = new TestStorage();
    const source = 'fs:/' + '\\"'.repeat(7_000);
    const hugeSourceId = await store.append({
      source,
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'large source, small body',
    });
    const smallId = await store.append(
      evShape(1, { content: 'later reachable atom' }),
    );

    const page = await getAtoms(store, {
      atom_ids: [hugeSourceId, smallId],
    });

    expect(page.atoms.map((atom) => atom.id)).toEqual([hugeSourceId, smallId]);
    expect(page.atoms[0]?.source).toBe(source);
    expect(page.atoms[0]?.truncations).toEqual([]);
    expect(page.atoms_deferred).toBe(0);
    expect(page.next_cursor).toBeNull();
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
  });

  it('continuation reports missing IDs once and rejects changed request options', async () => {
    const store = new TestStorage();
    const ids: string[] = [];
    for (let i = 0; i < 48; i++) {
      ids.push(
        await store.append(
          evShape(i, {
            content: PAGE_FILLING_BODY,
            metadata: {
              session_id: `s${i}`,
              tool_calls: Array.from({ length: 30 }, () => ({
                name: 'Bash',
                args: 'x'.repeat(2_000),
                output: 'y'.repeat(1_000),
              })),
            },
          }),
        ),
      );
    }
    const missingA = '00000000-0000-0000-0000-000000000001';
    const missingB = '00000000-0000-0000-0000-000000000002';
    const requested = [missingA, ...ids.slice(0, 24), missingB, ...ids.slice(24)];

    const first = await getAtoms(store, { atom_ids: requested });
    expect(first.atoms_missing).toBe(2);
    expect(first.atoms_missing_ids).toEqual([missingA, missingB]);
    expect(first.next_cursor).not.toBeNull();

    const tamperedPayload = JSON.parse(
      Buffer.from(first.next_cursor!, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const requestDigest = tamperedPayload['r'] as string;
    tamperedPayload['r'] = `${requestDigest.startsWith('0') ? '1' : '0'}${requestDigest.slice(1)}`;
    const tamperedCursor = Buffer.from(
      JSON.stringify(tamperedPayload),
      'utf8',
    ).toString('base64url');
    await expect(
      getAtoms(store, {
        atom_ids: requested,
        cursor: tamperedCursor,
      }),
    ).rejects.toThrow(/GET_ATOMS_CURSOR_INVALID.*integrity/);

    const second = await getAtoms(store, {
      atom_ids: requested,
      cursor: first.next_cursor!,
    });
    expect(second.atoms_missing).toBe(0);
    expect(second.atoms_missing_ids).toEqual([]);

    await expect(
      getAtoms(store, {
        atom_ids: [...requested].reverse(),
        cursor: first.next_cursor!,
      }),
    ).rejects.toThrow(/GET_ATOMS_CURSOR_MISMATCH/);
    await expect(
      getAtoms(store, {
        atom_ids: requested,
        cursor: first.next_cursor!,
        fields: ['content'],
      }),
    ).rejects.toThrow(/GET_ATOMS_CURSOR_MISMATCH/);
  });

  it('next_cursor preserves newest_first de-duplication and timestamp order', async () => {
    const store = new TestStorage();
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      ids.push(
        await store.append(
          evShape(i, {
            content: PAGE_FILLING_BODY,
            metadata: {
              session_id: `s${i}`,
              tool_calls: Array.from({ length: 30 }, () => ({
                name: 'Bash',
                args: 'x'.repeat(2_000),
                output: 'y'.repeat(1_000),
              })),
            },
          }),
        ),
      );
    }
    const requested = [ids[0]!, ...ids, ids[0]!, ids[29]!];
    const recovered: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await getAtoms(store, {
        atom_ids: requested,
        prefer: 'newest_first',
        ...(cursor !== undefined ? { cursor } : {}),
      });
      recovered.push(...page.atoms.map((atom) => atom.id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);

    expect(recovered).toEqual([...ids].reverse());
    expect(new Set(recovered).size).toBe(ids.length);
  });

  it('REGRESSION (post-build review): final envelope respects the ceiling even with many missing IDs after a near-ceiling accepted prefix', async () => {
    const store = new TestStorage();
    // 10 atoms whose projected bodies sit just under the ceiling together,
    // requested with 40 missing UUIDs.
    const realIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = await store.append(
        evShape(i, {
          content: 'c'.repeat(7_300),
          metadata: {
            session_id: `s${i}`,
            tool_calls: Array.from({ length: 30 }, () => ({
              name: 'Bash',
              args: 'x'.repeat(2_000),
              output: 'y'.repeat(1_000),
            })),
          },
        }),
      );
      realIds.push(id);
    }
    const missingIds = Array.from(
      { length: 40 },
      (_, i) => `00000000-0000-0000-0000-${i.toString().padStart(12, '0')}`,
    );
    const requested = [...realIds, ...missingIds];

    const r = await getAtoms(store, { atom_ids: requested });

    expect(JSON.stringify(r).length).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
  });

  it('stays under the ceiling when missing IDs are expensive to JSON-escape', async () => {
    const store = new TestStorage();
    const realId = await store.append(evShape(1, { content: 'c'.repeat(45_000) }));
    const ids = Array.from(
      { length: GET_ATOMS_MAX_IDS - 1 },
      (_, i) => '\u0001'.repeat(126) + i.toString().padStart(2, '0'),
    );

    const r = await getAtoms(store, { atom_ids: [realId, ...ids] });

    expect(r.atoms_missing_ids).toEqual(ids);
    expect(r.atoms_missing).toBe(ids.length);
    expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
    const retry = await getAtoms(store, { atom_ids: [realId] });
    expect(retry.atoms.map((atom) => atom.id)).toEqual([realId]);
  });

  describe("prefer='newest_first' (item 032)", () => {
    it('sorts returned atoms by timestamp DESCENDING (newest first)', async () => {
      const store = new TestStorage();
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push(await store.append(evShape(i)));
      }
      const r = await getAtoms(store, {
        atom_ids: ids,
        prefer: 'newest_first',
      });
      // evShape(i) has timestamp 10:0i:00 — so descending = ids[4..0].
      expect(r.atoms.map((a) => a.id)).toEqual([ids[4], ids[3], ids[2], ids[1], ids[0]]);
      expect(r.atoms_deferred).toBe(0);
    });

    it('missing IDs are appended at the END of iteration order under newest_first', async () => {
      const store = new TestStorage();
      const id1 = await store.append(evShape(1));
      const id2 = await store.append(evShape(2));
      const fake = '00000000-0000-0000-0000-000000000000';
      const r = await getAtoms(store, {
        atom_ids: [fake, id1, id2],
        prefer: 'newest_first',
      });
      expect(r.atoms.map((a) => a.id)).toEqual([id2, id1]);
      expect(r.atoms_missing_ids).toEqual([fake]);
    });

    it('duplicate IDs in input are de-duplicated to first occurrence (NEW opt-in behavior, R2-3)', async () => {
      const store = new TestStorage();
      const id1 = await store.append(evShape(1));
      const id2 = await store.append(evShape(2));
      const r = await getAtoms(store, {
        atom_ids: [id1, id1, id2, id1],
        prefer: 'newest_first',
      });
      expect(r.atoms.map((a) => a.id)).toEqual([id2, id1]);
      expect(r.atoms.length).toBe(2);
    });

    it("prefer='as_requested' (default) preserves the existing duplicate-returns-duplicates contract (R2-3 asymmetry)", async () => {
      const store = new TestStorage();
      const id1 = await store.append(evShape(1));
      const r = await getAtoms(store, { atom_ids: [id1, id1, id1] });
      expect(r.atoms.length).toBeGreaterThanOrEqual(1);
      for (const a of r.atoms) expect(a.id).toBe(id1);
    });

    it('AC4 demotion-of-drops: budget overflow drops the OLDEST atoms (and missing IDs) first, NOT the newest', async () => {
      // 8 atoms with mixed timestamps plus 2 missing IDs; the budget fits about
      // 4 atoms.
      const store = new TestStorage();
      const heavyMeta = {
        session_id: 's',
        tool_calls: Array.from({ length: 30 }, () => ({
          name: 'Bash',
          args: 'x'.repeat(2_000),
          output: 'y'.repeat(1_000),
        })),
      };
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        const ts = `2026-05-09T10:${i.toString().padStart(2, '0')}:00.000Z`;
        const id = await store.append({
          source: `fs:/tmp/sess-${i}.jsonl`,
          timestamp: ts,
          content: PAGE_FILLING_BODY,
          metadata: { ...heavyMeta },
        });
        ids.push(id);
      }
      const missing1 = '00000000-0000-0000-0000-000000000001';
      const missing2 = '00000000-0000-0000-0000-000000000002';
      const input = [...ids, missing1, missing2];

      const rNewest = await getAtoms(store, { atom_ids: input, prefer: 'newest_first' });
      const survivedIds = rNewest.atoms.map((a) => a.id);
      const droppedIds = input.filter((candidate) => !survivedIds.includes(candidate));
      expect(droppedIds).toContain(missing1);
      expect(droppedIds).toContain(missing2);
      for (const sid of survivedIds) {
        const sIdx = ids.indexOf(sid);
        const droppedReals = droppedIds.filter((d) => d !== missing1 && d !== missing2);
        for (const dropped of droppedReals) {
          const dIdx = ids.indexOf(dropped);
          expect(sIdx).toBeGreaterThan(dIdx);
        }
      }

      const rAsReq = await getAtoms(store, { atom_ids: input });
      const asReqDropped = input.filter(
        (candidate) => !rAsReq.atoms.some((atom) => atom.id === candidate),
      );
      const acceptedIdxs = rAsReq.atoms.map((a) => input.indexOf(a.id));
      const droppedIdxs = asReqDropped.map((d) => input.indexOf(d));
      const maxAccepted = Math.max(...acceptedIdxs);
      const minDropped = Math.min(...droppedIdxs);
      expect(maxAccepted).toBeLessThan(minDropped);

      expect(survivedIds).not.toEqual(rAsReq.atoms.map((a) => a.id));
    });

    it('envelope ceiling still enforced under newest_first', async () => {
      const store = new TestStorage();
      const ids: string[] = [];
      for (let i = 0; i < 50; i++) {
        const id = await store.append(
          evShape(i, {
            content: PAGE_FILLING_BODY,
            metadata: {
              session_id: `s${i}`,
              tool_calls: Array.from({ length: 30 }, () => ({
                name: 'Bash',
                args: 'x'.repeat(2_000),
                output: 'y'.repeat(1_000),
              })),
            },
          }),
        );
        ids.push(id);
      }
      const r = await getAtoms(store, {
        atom_ids: ids,
        prefer: 'newest_first',
      });
      expect(JSON.stringify(r).length).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
    });
  });

  it('a missing ID in the middle does not disturb the returned order', async () => {
    const store = new TestStorage();
    const realIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      realIds.push(await store.append(evShape(i)));
    }
    const fake = '00000000-0000-0000-0000-000000000000';
    const r = await getAtoms(store, {
      atom_ids: [realIds[0]!, fake, realIds[1]!, realIds[2]!],
    });
    expect(r.atoms.map((a) => a.id)).toEqual([realIds[0], realIds[1], realIds[2]]);
    expect(r.atoms_missing_ids).toEqual([fake]);
    expect(r.atoms_missing).toBe(1);
  });

  it('reads one row at a time and no row past the page, however many large IDs are asked for', async () => {
    const store = new TestStorage();
    const ids: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      ids.push(await store.append(evShape(i, { content: `${i} ${'x'.repeat(60_000)}` })));
    }
    const reads: { ids: number; headers: boolean }[] = [];
    const getByIds = store.getByIds.bind(store);
    store.getByIds = (requested, options) => {
      reads.push({ ids: requested.length, headers: options?.headers_only === true });
      return getByIds(requested, options);
    };

    const page = await getAtoms(store, { atom_ids: ids });

    expect(page.atoms.map((atom) => atom.id)).toEqual([ids[0]]);
    expect(page.atoms_deferred).toBe(39);
    // Every header in one read; then the row returned and the one row that proved the page full.
    expect(reads).toEqual([
      { ids: 40, headers: true },
      { ids: 1, headers: false },
      { ids: 1, headers: false },
    ]);

    reads.length = 0;
    const newest = await getAtoms(store, { atom_ids: ids, prefer: 'newest_first' });
    expect(newest.atoms.map((atom) => atom.id)).toEqual([ids[39]]);
    expect(reads.filter((read) => !read.headers)).toHaveLength(2);
  });

  it('reads an atom larger than one result whole, piece by piece, with offset', async () => {
    const store = new TestStorage();
    const metadata = {
      session_id: 'big',
      thinking: `thought 😀 ${'t'.repeat(90_000)}`,
      tool_calls: [{ name: 'Bash', args: 'npm test', output: `"quoted" \\ ${'o'.repeat(200_000)} END` }],
    };
    const content = `USER: run it\n\nASSISTANT: ${'😀'.repeat(30_000)} done`;
    const id = await store.append(evShape(1, { content, metadata }));

    const clipped = await getAtoms(store, { atom_ids: [id] });
    expect(clipped.atoms[0]!.truncations).toEqual(expect.arrayContaining(['metadata']));

    let text = '';
    let pieces = 0;
    for (let offset: number | null = 0; offset !== null; ) {
      const page = await getAtoms(store, { atom_ids: [id], offset });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
      const [atom] = page.atoms;
      expect(atom).toMatchObject({ id, truncations: [] });
      text += atom!.text!;
      pieces += 1;
      offset = atom!.next_offset ?? null;
    }
    expect(pieces).toBeGreaterThan(4);
    expect(JSON.parse(text)).toEqual({ content, metadata });

    const thinkingOnly = await getAtoms(store, { atom_ids: [id], fields: ['content'], offset: 0 });
    expect(thinkingOnly.atoms[0]!.text!.startsWith('{"content":"USER: run it')).toBe(true);
    await expect(getAtoms(store, { atom_ids: [id, id], offset: 0 })).rejects.toThrow(
      'get_atoms: offset reads one atom: send a single ID and no cursor',
    );
    await expect(getAtoms(store, { atom_ids: [id], offset: 10_000_000 })).rejects.toThrow(
      /offset 10000000 is past the end/,
    );
    const absent = await getAtoms(store, { atom_ids: ['not-stored'], offset: 0 });
    expect(absent).toMatchObject({ atoms: [], atoms_missing_ids: ['not-stored'] });
  });
});
