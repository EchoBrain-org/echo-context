import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { basename } from 'node:path';

const WAL_HEADER_BYTES = 32;
const FRAME_HEADER_BYTES = 24;
const WAL_MAGIC = [0x377f0682, 0x377f0683];
/** SQLite keeps its file locks at this byte offset and never uses the page there. */
const LOCK_BYTE_OFFSET = 0x40000000;

/**
 * Refuse a database file whose write-ahead log was written for another file.
 *
 * A log is only restarted once every page in it has reached the database
 * file. So whatever page the log's last commit counts, and the file is too
 * short to hold, must be in the log. If one is in neither, the file was
 * replaced by an older one, by a copy from a backup for instance, while the
 * log of a killed process stayed beside it, and opening it would write that
 * log into the wrong file. Nothing is opened here: this reads the file's size
 * and the log's frame headers.
 */
export function assertWalFitsDatabase(dbPath: string): void {
  const walPath = `${dbPath}-wal`;
  if (!existsSync(dbPath) || !existsSync(walPath)) return;
  const wal = openSync(walPath, 'r');
  try {
    const header = Buffer.alloc(WAL_HEADER_BYTES);
    if (readSync(wal, header, 0, WAL_HEADER_BYTES, 0) < WAL_HEADER_BYTES) return;
    if (!WAL_MAGIC.includes(header.readUInt32BE(0))) return;
    const pageSize = header.readUInt32BE(8);
    if (pageSize < 512 || pageSize > 65_536) return;
    const salts = header.subarray(16, 24);
    const pagesInFile = Math.floor(statSync(dbPath).size / pageSize);
    const lockPage = Math.floor(LOCK_BYTE_OFFSET / pageSize) + 1;

    // Frames of the current log carry its salts and run from its start.
    const beyondFile = new Set<number>();
    let pagesAfterLastCommit = 0;
    const frame = Buffer.alloc(FRAME_HEADER_BYTES);
    for (
      let offset = WAL_HEADER_BYTES;
      readSync(wal, frame, 0, FRAME_HEADER_BYTES, offset) === FRAME_HEADER_BYTES &&
      frame.subarray(8, 16).equals(salts);
      offset += FRAME_HEADER_BYTES + pageSize
    ) {
      const page = frame.readUInt32BE(0);
      if (page > pagesInFile) beyondFile.add(page);
      const pagesAfterCommit = frame.readUInt32BE(4);
      if (pagesAfterCommit !== 0) pagesAfterLastCommit = pagesAfterCommit;
    }
    for (let page = pagesInFile + 1; page <= pagesAfterLastCommit; page += 1) {
      if (page === lockPage || beyondFile.has(page)) continue;
      throw new Error(
        `${basename(walPath)} does not belong to this database file: ${dbPath} has ` +
          `${pagesInFile} pages, the log's last commit counts ${pagesAfterLastCommit}, and ` +
          `page ${page} is in neither. The file was replaced while the log of a killed ` +
          `process was left beside it. If it was restored from a backup, delete ` +
          `${walPath} and ${dbPath}-shm, then start again.`,
      );
    }
  } finally {
    closeSync(wal);
  }
}
