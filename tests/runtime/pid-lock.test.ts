import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { acquirePidLock, processIdentity } from '../../src/runtime/pid-lock.js';

// A filesystem without hard links, ExFAT for one, refuses `link` like this.
const links = vi.hoisted(() => ({ supported: true }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    linkSync: (from: string, to: string): void => {
      if (links.supported) return fs.linkSync(from, to);
      throw Object.assign(new Error('ENOTSUP: operation not supported, link'), {
        code: 'ENOTSUP',
      });
    },
  };
});
const NO_LINKS = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
fs.linkSync = () => {
  throw Object.assign(new Error('ENOTSUP: operation not supported, link'), { code: 'ENOTSUP' });
};
syncBuiltinESMExports();
`;

const MODULE = fileURLToPath(new URL('../../src/runtime/pid-lock.ts', import.meta.url));
// No process has this pid: it is above the largest macOS and Linux allow.
const DEAD_PID = 4_999_999;

/** A process that takes the lock when told to, holds it for a moment and
 * reports when it had it. */
const CONTENDER = `
const { acquirePidLock } = await import(${JSON.stringify(MODULE)});
process.stdin.once('data', async () => {
  try {
    const lock = acquirePidLock(process.argv[1]);
    const from = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 80));
    process.stdout.write('HELD ' + from + ' ' + Date.now() + '\\n');
    lock.release();
  } catch (err) {
    process.stdout.write('REFUSED ' + err.message + '\\n');
  }
  process.exit(0);
});
process.stdout.write('READY\\n');
`;

async function contend(
  path: string,
  processes: number,
  hardLinks = true,
): Promise<Array<[number, number]>> {
  const children = Array.from({ length: processes }, () => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        (hardLinks ? '' : NO_LINKS) + CONTENDER,
        path,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    );
    let output = '';
    const ready = new Promise<void>((resolve) => {
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('READY')) resolve();
      });
    });
    const done = new Promise<string>((resolve) => child.on('exit', () => resolve(output)));
    return { child, ready, done };
  });
  await Promise.all(children.map(({ ready }) => ready));
  for (const { child } of children) child.stdin.write('go\n');
  const outputs = await Promise.all(children.map(({ done }) => done));
  return outputs.flatMap((output) => {
    const held = /HELD (\d+) (\d+)/.exec(output);
    return held === null ? [] : [[Number(held[1]), Number(held[2])] as [number, number]];
  });
}

describe('a process\'s identity', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('is worded the same whatever the locale and time zone of the shell that asks', () => {
    // A daemon under launchd has neither; the operator's shell may have any.
    vi.stubEnv('LC_ALL', 'C');
    const plain = processIdentity(process.pid);
    vi.stubEnv('LC_ALL', 'zh_CN.UTF-8');
    vi.stubEnv('TZ', process.env['TZ'] === 'Pacific/Kiritimati' ? 'UTC' : 'Pacific/Kiritimati');

    expect(plain).toMatch(/^\w{3} \w{3} +\d+ [\d:]+ \d{4}$/);
    expect(processIdentity(process.pid)).toBe(plain);
  });
});

describe('the pid lock', () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'echo-pid-lock-'));
    path = join(dir, 'daemon.pid');
  });

  afterEach(() => {
    links.supported = true;
    rmSync(dir, { recursive: true, force: true });
  });

  it('holds this process id until it is released, and leaves nothing behind', () => {
    const lock = acquirePidLock(path);
    expect(readFileSync(path, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n.+\\n$`));
    expect(() => acquirePidLock(path)).toThrow(`already running (pid ${process.pid})`);
    lock.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('takes over a lock left by a process that has died', () => {
    writeFileSync(path, `${DEAD_PID}\n`);
    const lock = acquirePidLock(path);
    expect(readFileSync(path, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n.+\\n$`));
    lock.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('takes over a lock whose process id now belongs to another, later process', () => {
    // This process is alive under that id, and did not start when the owner did.
    writeFileSync(path, `${process.pid}\nMon Jan  1 00:00:00 2001\n`);
    const lock = acquirePidLock(path);
    expect(readFileSync(path, 'utf8')).not.toContain('2001');
    expect(() => acquirePidLock(path)).toThrow(`is already running (pid ${process.pid})`);
    lock.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('takes over a lock file that holds no process id', () => {
    writeFileSync(path, '');
    const lock = acquirePidLock(path);
    expect(readFileSync(path, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n.+\\n$`));
    lock.release();
    expect(existsSync(path)).toBe(false);
  });

  it('takes over a dead lock even when the process that was replacing it died too', () => {
    writeFileSync(path, `${DEAD_PID}\n`);
    writeFileSync(`${path}.${DEAD_PID}`, `${DEAD_PID - 1}\n`);
    const lock = acquirePidLock(path);
    expect(readFileSync(path, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n.+\\n$`));
    lock.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it.each([
    ['no lock file', false],
    ['a lock file left by a dead process', true],
  ])(
    'is held by one process at a time when six take it at once with %s',
    async (_, stale) => {
      for (let round = 0; round < 10; round += 1) {
        rmSync(path, { force: true });
        if (stale) writeFileSync(path, `${DEAD_PID}\n`);
        const held = await contend(path, 6);
        expect(held.length).toBeGreaterThanOrEqual(1);
        const together = held.some(([from, to], index) =>
          held.some(
            ([otherFrom, otherTo], other) => index < other && from < otherTo && otherFrom < to,
          ),
        );
        expect(together).toBe(false);
      }
    },
    120_000,
  );
  describe('on a filesystem without hard links', () => {
    beforeEach(() => {
      links.supported = false;
    });

    it('holds this process id until it is released, and leaves nothing behind', () => {
      const lock = acquirePidLock(path);
      expect(readFileSync(path, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n.+\\n$`));
      expect(() => acquirePidLock(path)).toThrow(`already running (pid ${process.pid})`);
      lock.release();
      expect(readdirSync(dir)).toEqual([]);
    });

    it('takes over a lock left by a process that has died', () => {
      writeFileSync(path, `${DEAD_PID}\n`);
      const lock = acquirePidLock(path);
      expect(readFileSync(path, 'utf8')).toMatch(new RegExp(`^${process.pid}\\n.+\\n$`));
      lock.release();
      expect(readdirSync(dir)).toEqual([]);
    });

    it('does not take the lock while another process is putting its file there, and names what to remove', () => {
      mkdirSync(`${path}.placing`);
      expect(() => acquirePidLock(path)).toThrow(
        `another process is taking the lock at ${path}; if none is, remove ${path}.placing`,
      );
      expect(readdirSync(dir)).toEqual(['daemon.pid.placing']);
    });

    it.each([
      ['no lock file', false],
      ['a lock file left by a dead process', true],
    ])(
      'is held by one process at a time when six take it at once with %s',
      async (_, stale) => {
        for (let round = 0; round < 10; round += 1) {
          rmSync(path, { force: true });
          if (stale) writeFileSync(path, `${DEAD_PID}\n`);
          const held = await contend(path, 6, false);
          expect(held.length).toBeGreaterThanOrEqual(1);
          const together = held.some(([from, to], index) =>
            held.some(
              ([otherFrom, otherTo], other) => index < other && from < otherTo && otherFrom < to,
            ),
          );
          expect(together).toBe(false);
          expect(readdirSync(dir)).toEqual([]);
        }
      },
      120_000,
    );
  });
});
