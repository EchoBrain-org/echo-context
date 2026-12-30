import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { normalizeEvent } from '../../src/context-adapters/normalization.js';
import {
  projectKeyForCanonicalRoot,
  projectOfRow,
  rowIsInScope,
  type ProjectScope,
} from '../../src/project-identity.js';
import { StorageScanBudgetExceededError } from '../../src/storage/budgets.js';
import type { QueryFilter } from '../../src/storage/interface.js';
import { normalizeLegacyProjectRoots } from '../../src/storage/project-filter.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

// The row-to-project rule is written once, in project-identity.ts. Storage's
// SQL filter is its only translation. Every combination of the three identity
// fields a row has ever stored, valid or not, is read through both.

const ABSENT = Symbol('absent');
type Field = string | number | null | typeof ABSENT;

const REPO = '/users/dev/myrepo';
const REPO_AS_TYPED = '/Users/Dev/MyRepo';
const PROJECT_KEYS: Field[] = [
  ABSENT,
  projectKeyForCanonicalRoot(REPO),
  projectKeyForCanonicalRoot('/other'),
  'another:key:/users/dev/myrepo',
  'github.com/org/repo',
  null,
  '',
  7,
];
const CANONICAL_ROOTS: Field[] = [ABSENT, REPO, '/other', null, '', 7];
const REPO_ROOTS: Field[] = [
  ABSENT,
  REPO,
  REPO_AS_TYPED,
  `${REPO_AS_TYPED}/packages/api`,
  `${REPO}/`,
  `${REPO}/a/../b`,
  `${REPO}/..`,
  `${REPO}-sibling`,
  '/users/dev',
  '/link/to/repo/sub',
  'relative/dir',
  null,
  '',
  7,
];

const SCOPES: { key: string; legacy_project_roots?: string[] }[] = [
  { key: projectKeyForCanonicalRoot(REPO) },
  { key: projectKeyForCanonicalRoot(REPO), legacy_project_roots: [REPO_AS_TYPED, '/link/to/repo'] },
  { key: projectKeyForCanonicalRoot('/other'), legacy_project_roots: ['/other/'] },
  { key: 'github.com/org/repo' },
  { key: 'github.com/org/repo', legacy_project_roots: [REPO_AS_TYPED] },
];

interface Row {
  id: string;
  metadata: Record<string, unknown>;
}

async function allMatching(storage: SqliteStorage, filter: QueryFilter): Promise<Set<string>> {
  const ids = new Set<string>();
  let before: QueryFilter['before'];
  for (;;) {
    try {
      const page = await storage.query({ ...filter, limit: 200, ...(before ? { before } : {}) });
      for (const event of page) ids.add(event.id);
      const last = page.at(-1);
      if (last === undefined || page.length < 200) return ids;
      before = { timestamp: last.timestamp, id: last.id };
    } catch (error) {
      if (!(error instanceof StorageScanBudgetExceededError)) throw error;
      for (const id of error.matched_ids) ids.add(id);
      before = error.resume_cursor;
    }
  }
}

describe('the row-to-project rule and its SQL translation', () => {
  let storage: SqliteStorage;
  const rows: Row[] = [];

  beforeAll(async () => {
    storage = new SqliteStorage(':memory:');
    let n = 0;
    for (const project_key of PROJECT_KEYS) {
      for (const canonical_root of CANONICAL_ROOTS) {
        for (const repo_root of REPO_ROOTS) {
          const metadata: Record<string, unknown> = { session_id: `s-${n}` };
          if (project_key !== ABSENT) metadata['project_key'] = project_key;
          if (canonical_root !== ABSENT) metadata['canonical_root'] = canonical_root;
          if (repo_root !== ABSENT) metadata['repo_root'] = repo_root;
          const id = await storage.append({
            source: `fs:/Users/dev/.claude/projects/-x/s-${n}.jsonl`,
            timestamp: new Date(Date.parse('2026-06-01T00:00:00.000Z') + n * 1000).toISOString(),
            content: `USER: q${n}\n\nASSISTANT: a${n}`,
            metadata,
          });
          rows.push({ id, metadata });
          n += 1;
        }
      }
    }
  });
  afterAll(() => storage.close());

  it.each(SCOPES)('a query for $key $legacy_project_roots reaches the rows the rule says', async (scope) => {
    const reached = await allMatching(storage, {
      project_key: scope.key,
      ...(scope.legacy_project_roots ? { legacy_project_roots: scope.legacy_project_roots } : {}),
    });
    const projectScope: ProjectScope = {
      key: scope.key,
      roots: normalizeLegacyProjectRoots(scope.key, scope.legacy_project_roots),
    };
    const expected = rows.filter((row) => rowIsInScope(row.metadata, projectScope)).map((row) => row.id);

    expect(expected.length).toBeGreaterThan(0);
    expect([...reached].sort()).toEqual(expected.sort());
  });

  it('a workspace query reaches every row whose project is that workspace', () => {
    for (const row of rows) {
      const project = projectOfRow(row.metadata);
      if (project === undefined || project.fallback === true) continue;
      const scope = { key: project.key, roots: normalizeLegacyProjectRoots(project.key, undefined) };
      expect(rowIsInScope(row.metadata, scope), JSON.stringify(row.metadata)).toBe(true);
    }
  });

  it('no query for another workspace reaches a row that names one', () => {
    const other = { key: projectKeyForCanonicalRoot('/third'), roots: ['/third', '/users', '/'] };
    for (const row of rows) {
      const project = projectOfRow(row.metadata);
      if (project === undefined || project.fallback === true) continue;
      expect(rowIsInScope(row.metadata, other), JSON.stringify(row.metadata)).toBe(false);
    }
  });

  it('normalization reports the project the rule gives, and none where it gives none', async () => {
    for (const row of rows) {
      const [event] = await storage.getByIds([row.id]);
      const atom = normalizeEvent(event!);
      expect(atom?.project, JSON.stringify(row.metadata)).toEqual(projectOfRow(row.metadata));
    }
  });

  it('a row that stored only a directory is marked as a fallback, and no other row is', () => {
    for (const row of rows) {
      const { project_key, canonical_root, repo_root } = row.metadata;
      const onlyDirectory = project_key === undefined && canonical_root === undefined;
      const project = projectOfRow(row.metadata);
      if (project === undefined) continue;
      expect(project.fallback === true, JSON.stringify(row.metadata)).toBe(onlyDirectory);
      if (onlyDirectory) expect(project.key).toBe(projectKeyForCanonicalRoot(repo_root as string));
    }
  });
});
