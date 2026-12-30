-- A database is told from another by a random id stored in it once. A backup
-- carries the id, so a restored backup is the same database wherever its file
-- lands; a different database has a different id, or none.
CREATE TABLE context_database (
  singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
  database_id  TEXT NOT NULL CHECK (length(database_id) = 32)
);
INSERT INTO context_database (singleton_id, database_id)
VALUES (1, lower(hex(randomblob(16))));
