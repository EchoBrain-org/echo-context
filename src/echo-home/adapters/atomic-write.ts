import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export type AtomicWriteErrorCode =
  | 'EACCES'
  | 'ENOSPC'
  | 'ENOTDIR'
  | 'ENOENT'
  | 'EISDIR'
  | 'EROFS'
  | 'EEXIST'
  | 'ELOOP'
  | 'UNKNOWN';

export class AtomicWriteError extends Error {
  constructor(
    public readonly code: AtomicWriteErrorCode,
    public readonly file: string,
    message: string,
  ) {
    super(message);
    this.name = 'AtomicWriteError';
  }
}

export interface AtomicWriteOpts {
  filePath: string;
  content: string | Buffer;
  secretSensitive?: boolean;
}

function errnoCode(err: unknown): AtomicWriteErrorCode {
  if (err instanceof Error && 'code' in err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (
      code === 'EACCES' ||
      code === 'ENOSPC' ||
      code === 'ENOTDIR' ||
      code === 'ENOENT' ||
      code === 'EISDIR' ||
      code === 'EROFS' ||
      code === 'EEXIST' ||
      code === 'ELOOP'
    ) {
      return code;
    }
  }
  return 'UNKNOWN';
}

function bestEffortUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // best-effort
  }
}

export function atomicWrite(opts: AtomicWriteOpts): void {
  const absPath = resolve(opts.filePath);
  const secretSensitive = opts.secretSensitive === true;

  let existingMode: number | undefined;

  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink()) {
      throw new AtomicWriteError(
        'EEXIST',
        absPath,
        `refusing to write through symlink at ${absPath}`,
      );
    }
    if (lst.isDirectory()) {
      throw new AtomicWriteError('EISDIR', absPath, `target is a directory: ${absPath}`);
    }
    existingMode = lst.mode & 0o777;
  } catch (err) {
    if (err instanceof AtomicWriteError) throw err;
    const code = errnoCode(err);
    if (code !== 'ENOENT') {
      throw new AtomicWriteError(code, absPath, `lstat failed: ${(err as Error).message}`);
    }
  }

  let mode: number;
  let lockTo600 = false;
  if (existingMode !== undefined) {
    if (secretSensitive && (existingMode & 0o077) !== 0) {
      mode = 0o600;
      lockTo600 = true;
    } else {
      mode = existingMode;
    }
  } else if (secretSensitive) {
    mode = 0o600;
    lockTo600 = true;
  } else {
    mode = 0o666;
  }

  const tempPath = `${absPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;

  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'w', mode);
    const buffer =
      typeof opts.content === 'string' ? Buffer.from(opts.content, 'utf8') : opts.content;
    writeSync(fd, buffer, 0, buffer.length, 0);
    if (lockTo600) {
      fchmodSync(fd, 0o600);
    } else if (existingMode !== undefined) {
      // Re-apply existing mode in case the process umask stripped bits.
      fchmodSync(fd, existingMode);
    }
    // A rename can reach the disk before the bytes it names.
    fsyncSync(fd);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
      fd = undefined;
    }
    bestEffortUnlink(tempPath);
    if (err instanceof AtomicWriteError) throw err;
    const code = errnoCode(err);
    throw new AtomicWriteError(
      code,
      absPath,
      `failed to write temp file: ${(err as Error).message}`,
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // best-effort
      }
    }
  }

  try {
    renameSync(tempPath, absPath);
  } catch (err) {
    bestEffortUnlink(tempPath);
    const code = errnoCode(err);
    throw new AtomicWriteError(
      code,
      absPath,
      `rename to ${absPath} failed: ${(err as Error).message}`,
    );
  }
}
