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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The pid a lock file holds, `null` if it holds none, `undefined` if there
 * is no file. */
function readPid(path: string): number | null | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  const value = Number(text.trim());
  return Number.isInteger(value) && value > 0 ? value : null;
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
      `another process is taking the daemon PID lock at ${path}; if none is, remove ${placing}`,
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
  writeFileSync(own, `${process.pid}\n`, { mode: 0o600 });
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
      const owner = readPid(path);
      if (owner === undefined) continue;
      if (owner !== null && isProcessAlive(owner)) {
        throw new Error(`echo-context daemon is already running (pid ${owner})`);
      }
      const replacing = acquirePidLock(`${path}.${owner ?? 'unreadable'}`);
      try {
        if (readPid(path) === owner) {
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
  throw new Error(`could not acquire daemon PID lock at ${path}`);
}

function held(path: string): PidLock {
  let released = false;
  return {
    path,
    release: () => {
      if (released) return;
      released = true;
      if (readPid(path) === process.pid) unlinkIfPresent(path);
    },
  };
}
