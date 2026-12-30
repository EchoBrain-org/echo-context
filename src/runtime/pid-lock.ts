import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

export interface PidLock {
  path: string;
  release: () => void;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** When the process with this id started, as `ps` words it; null when it
 * cannot be told. A process id is reused, a start time with it is not. `ps`
 * words a date by its caller's locale and time zone, so it is given neither
 * and words every date as it does for a daemon under launchd. */
export function processIdentity(pid: number): string | null {
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { LC_ALL: 'C' },
  });
  if (result.status !== 0) return null;
  const identity = (result.stdout ?? '').trim();
  return identity.length > 0 ? identity : null;
}

/** Whether the process a lock names still runs: its id is alive and, where
 * both start times are known, it started when the owner did. */
export function sameLiveProcess(pid: number, identity: string | null): boolean {
  if (!isProcessAlive(pid)) return false;
  const observed = processIdentity(pid);
  return identity === null || observed === null || observed === identity;
}

interface Owner {
  pid: number | null;
  identity: string | null;
  /** The file as it was read, to tell whether it is still this owner's. */
  text: string;
}

/** What a lock file says of its owner: a pid on the first line, when that
 * process started on the second. `undefined` if there is no file. */
function readOwner(path: string): Owner | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const [first = '', second = ''] = text.split('\n');
  const value = Number(first.trim());
  return {
    pid: Number.isInteger(value) && value > 0 ? value : null,
    identity: second.trim().length > 0 ? second.trim() : null,
    text,
  };
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** What `link` fails with on a filesystem that has no hard links. */
const NO_HARD_LINKS = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS']);

/** What `linkSync(own, path)` does, where there are no hard links: the lock
 * file appears whole, and only if none is there. Only one process can make
 * the folder, and only the one that made it looks and then renames. */
function placeWithoutLink(own: string, path: string): void {
  const placing = `${path}.placing`;
  try {
    mkdirSync(placing);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw new Error(
      `another process is taking the lock at ${path}; if none is, remove ${placing}`,
    );
  }
  try {
    if (existsSync(path)) throw Object.assign(new Error(`${path} exists`), { code: 'EEXIST' });
    renameSync(own, path);
  } finally {
    rmdirSync(placing);
  }
}

/**
 * Acquire a single-process lock without inheriting a dead process's file.
 *
 * The lock file appears by hard link, with the pid already in it, so no one
 * reads it half written and only one process can create it. A dead owner's
 * file is never deleted: it is replaced, by rename, by the one process that
 * holds a second lock named after that owner and has seen, while holding it,
 * that the file is still that owner's. So no process can take away a lock
 * that a live process has just acquired.
 */
export function acquirePidLock(path: string): PidLock {
  mkdirSync(dirname(path), { recursive: true });
  const own = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(own, `${process.pid}\n${processIdentity(process.pid) ?? ''}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        try {
          linkSync(own, path);
        } catch (err) {
          if (!NO_HARD_LINKS.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
          placeWithoutLink(own, path);
        }
        return held(path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      const owner = readOwner(path);
      if (owner === undefined) continue;
      if (owner.pid !== null && sameLiveProcess(owner.pid, owner.identity)) {
        throw new Error(
          `another echo-context install, upgrade, restore or uninstall is already running ` +
            `(pid ${owner.pid})`,
        );
      }
      const replacing = acquirePidLock(`${path}.${owner.pid ?? 'unreadable'}`);
      try {
        if (readOwner(path)?.text === owner.text) {
          renameSync(own, path);
          return held(path);
        }
      } finally {
        replacing.release();
      }
    }
  } finally {
    unlinkIfPresent(own);
  }
  throw new Error(`could not acquire the lock at ${path}`);
}

function held(path: string): PidLock {
  let released = false;
  return {
    path,
    release: () => {
      if (released) return;
      released = true;
      if (readOwner(path)?.pid === process.pid) unlinkIfPresent(path);
    },
  };
}
