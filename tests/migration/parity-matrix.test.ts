import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
describe('AC6 — parity matrix + source inventory', () => {
  it('the disposition counts partition the full 217-path inventory', () => {
    const pm = JSON.parse(readFileSync(join(ROOT, 'provenance/parity-matrix.v1.json'), 'utf8')) as {
      counts: { ported: number; rewritten: number; duplicated: number; excluded: number; total: number };
    };
    expect(pm.counts.ported + pm.counts.rewritten + pm.counts.duplicated + pm.counts.excluded).toBe(217);
    expect(pm.counts).toMatchObject({ ported: 144, rewritten: 7, duplicated: 1, excluded: 65, total: 217 });
  });

  it('every provenance document validates against its committed schema', () => {
    const ajv = new Ajv({ allErrors: true, strict: false });
    const pairs: [string, string][] = [
      ['target-only-policy.v1.json', 'target-only-policy.v1.schema.json'],
      ['runtime-inventory.v1.json', 'runtime-inventory.v1.schema.json'],
      ['source-evidence.v1.json', 'source-evidence.v1.schema.json'],
      ['parity-matrix.v1.json', 'parity-matrix.v1.schema.json'],
      ['source-extraction.v1.json', 'source-extraction.v1.schema.json'],
      ['lifecycle-expected.v1.json', 'lifecycle-expected.v1.schema.json'],
      ['lifecycle-observed.v1.json', 'lifecycle-observed.v1.schema.json'],
      ['native-toolchain.v1.json', 'native-toolchain.v1.schema.json'],
      ['context-tool-parity.v1.json', 'context-tool-parity.v1.schema.json'],
    ];
    for (const [doc, schema] of pairs) {
      const s = JSON.parse(readFileSync(join(ROOT, 'provenance/schemas', schema), 'utf8'));
      const d = JSON.parse(readFileSync(join(ROOT, 'provenance', doc), 'utf8'));
      const validate = ajv.compile(s);
      const ok = validate(d);
      if (!ok) throw new Error(`${doc} fails ${schema}: ${JSON.stringify(validate.errors)}`);
      expect(ok).toBe(true);
    }
  });
});
