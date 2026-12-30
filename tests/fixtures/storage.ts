import { SqliteStorage } from '../../src/storage/sqlite.js';

/** The storage tests run on: the one implementation, on an in-memory database. */
export class TestStorage extends SqliteStorage {
  constructor() {
    super(':memory:');
  }
}
