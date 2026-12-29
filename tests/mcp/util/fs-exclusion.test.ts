import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXCLUDE_FS_SURFACE, withFsExclusion } from '../../../src/mcp/util/fs-exclusion.js';

describe('fs-exclusion helper', () => {
  it('EXCLUDE_FS_SURFACE matches the historic hardcoded shape', () => {
    expect([...EXCLUDE_FS_SURFACE]).toEqual(['fs']);
  });

  it('withFsExclusion adds the exclusion to an existing filter', () => {
    const f = withFsExclusion({ source_prefix: 'fs:foo', limit: 1 });
    expect(f.source_prefix).toBe('fs:foo');
    expect(f.limit).toBe(1);
    expect(f.exclude_metadata_surface).toEqual(['fs']);
  });

  it('withFsExclusion preserves existing fields without aliasing the readonly tuple', () => {
    const f = withFsExclusion({});
    f.exclude_metadata_surface.push('other');
    expect([...EXCLUDE_FS_SURFACE]).toEqual(['fs']);
  });
});

// Scans every TypeScript file under src/mcp except the helper for an inline
// `exclude_metadata_surface: [...` literal.
describe('AC5 — exclude_metadata_surface single source of truth', () => {
  it('no inline `exclude_metadata_surface: [...]` literal survives outside the helper file', () => {
    const HERE = dirname(fileURLToPath(import.meta.url));
    const MCP_ROOT = join(HERE, '..', '..', '..', 'src', 'mcp');
    const HELPER_REL = join('util', 'fs-exclusion.ts');
    const PATTERN = /\bexclude_metadata_surface\s*:\s*\[/;
    const offenders: { path: string; line: number; text: string }[] = [];

    function walk(dir: string): void {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
          walk(full);
          continue;
        }
        if (!full.endsWith('.ts')) continue;
        if (full.endsWith(HELPER_REL)) continue;
        const src = readFileSync(full, 'utf8');
        const lines = src.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (PATTERN.test(lines[i]!)) {
            offenders.push({ path: full, line: i + 1, text: lines[i]!.trim() });
          }
        }
      }
    }
    walk(MCP_ROOT);

    if (offenders.length > 0) {
      const msg = offenders.map((o) => `  ${o.path}:${o.line}  ${o.text}`).join('\n');
      throw new Error(
        'AC5: inline `exclude_metadata_surface: [...]` literal found outside the helper file.\n' +
          'Migrate to `withFsExclusion(...)` from `src/mcp/util/fs-exclusion.ts`.\n' +
          offenders.length +
          ' offending site(s):\n' +
          msg,
      );
    }
    expect(offenders.length).toBe(0);
  });
});
