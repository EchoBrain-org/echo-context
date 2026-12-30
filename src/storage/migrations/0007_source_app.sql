-- Which app a row came from is one stored value. Capture writes it as
-- metadata.source_app. A row stored before capture did is told by its source
-- path; `legacySourceApp` in src/source-app.ts is the same table, and the two
-- are held together by a conformance test. One index serves every
-- app-scoped read, for any app name, so a new provider needs no migration.
--
-- The column is VIRTUAL: nothing is rewritten, and SQLite classifies rows
-- written by any process. It replaces source_family_mask and its five
-- partial indexes, which knew apps only by path.
CREATE TEMP TABLE echo_source_app_migration_guard (
  invalid_count INTEGER NOT NULL CHECK (invalid_count = 0)
);
INSERT INTO echo_source_app_migration_guard (invalid_count)
SELECT count(*)
FROM events
WHERE typeof(id) != 'text'
   OR typeof(source) != 'text'
   OR typeof(timestamp) != 'text'
   OR length(CAST(id AS BLOB)) > 256
   OR length(CAST(source AS BLOB)) > 16384
   OR length(CAST(timestamp AS BLOB)) > 128;
DROP TABLE echo_source_app_migration_guard;

DROP INDEX idx_events_source_family_cursor_timestamp_id;
DROP INDEX idx_events_source_family_claude_code_timestamp_id;
DROP INDEX idx_events_source_family_codex_timestamp_id;
DROP INDEX idx_events_source_family_git_timestamp_id;
DROP INDEX idx_events_source_family_granola_timestamp_id;
ALTER TABLE events DROP COLUMN source_family_mask;

ALTER TABLE events ADD COLUMN source_app TEXT
GENERATED ALWAYS AS (
  CASE
    WHEN json_valid(metadata)
     AND json_type(metadata, '$.source_app') = 'text'
    THEN json_extract(metadata, '$.source_app')
    WHEN substr(source, 1, 4) = 'git:' THEN 'git'
    WHEN substr(source, 1, 11) = 'api:granola' THEN 'granola'
    WHEN substr(lower(replace(source, char(92), '/')), 1, 3) != 'fs:' THEN NULL
    WHEN instr(lower(replace(source, char(92), '/')) || '/', '/.claude/projects/') > 0
    THEN 'claude_code'
    WHEN instr(lower(replace(source, char(92), '/')) || '/', '/.codex/sessions/') > 0
    THEN 'codex'
    WHEN instr(
           lower(replace(source, char(92), '/')) || '/',
           '/library/application support/cursor/'
         ) > 0
      OR instr(
           lower(replace(source, char(92), '/')) || '/',
           '/cursor/user/globalstorage/state.vscdb/'
         ) > 0
    THEN 'cursor'
  END
) VIRTUAL;

CREATE INDEX idx_events_source_app_timestamp_id
  ON events(source_app, timestamp DESC, id DESC);
