import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const calls: string[] = [];

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    fsyncSync: (fd: number) => {
      calls.push('sync');
      fs.fsyncSync(fd);
    },
    renameSync: (from: string, to: string) => {
      calls.push('rename');
      fs.renameSync(from, to);
    },
  };
});

describe('atomicWrite and a power cut', () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    calls.length = 0;
  });

  // A rename can reach the disk before the bytes it names, which leaves an
  // empty file under the final name.
  it('puts the bytes on disk before the file takes its name', async () => {
    const { atomicWrite } = await import(
      '../../../src/echo-home/adapters/atomic-write.js'
    );
    dir = mkdtempSync(join(tmpdir(), 'echo-atomic-durable-'));
    const path = join(dir, 'receipt.json');

    atomicWrite({ filePath: path, content: '{"status":"prepared"}\n' });

    expect(readFileSync(path, 'utf8')).toBe('{"status":"prepared"}\n');
    expect(calls).toEqual(['sync', 'rename']);
  });
});
