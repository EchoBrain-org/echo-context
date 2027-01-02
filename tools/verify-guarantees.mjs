#!/usr/bin/env node
// Proves that each guarantee below is held by a test: applies one deliberate
// violation at a time to a scratch copy of the tree, checks that the copy
// still compiles, and runs the test named for it. A violation that its test
// does not fail fails the run.
//
//   node tools/verify-guarantees.mjs                  every guarantee
//   node tools/verify-guarantees.mjs --only <regex>   guarantees whose id matches
//   node tools/verify-guarantees.mjs --whole-files    run every test of the named
//                                                     files, not the named test alone
//   node tools/verify-guarantees.mjs --tests <path>…  run these tests instead of
//                                                     the named ones (to ask
//                                                     "does anything catch it?")
//   node tools/verify-guarantees.mjs --verbose        name every failing test
//   node tools/verify-guarantees.mjs --list           print the table and exit
//
// To add a guarantee, add one entry: the rule, where it is written, a
// violation, the test file, and `proof`, part of the name of the test that
// must fail. A violation is one or more changes:
//
//   atStart(file, 'name' | 'Class.method', code)  code run first in a function
//       or method. `$0`, `$1`… stand for its parameters, so the entry depends
//       only on the function still existing under that name.
//   text(file, find, replace)                     a patch of lines; `find`
//       must occur exactly once.
//
// Prefer atStart on a function other code depends on. When the code a
// violation names is gone the run reports ANCHOR LOST, and when the violation
// no longer compiles DOES NOT COMPILE; both fail, so a guarantee cannot
// silently drop out of the table.

import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const SHARED = 'src/capture/extractors/_shared.ts';
const LIFECYCLE = 'src/capture/extractors/_lifecycle.ts';
const SAID = 'src/said.ts';
const ROW_PROVENANCE = 'src/normalize/adapters/_shared.ts';
const CODEX = 'src/capture/extractors/codex.ts';
const CLAUDE = 'src/capture/extractors/claude-code.ts';
const LAUNCHD = 'src/runtime/launchd.ts';
const SERVER = 'src/mcp/server.ts';
const SQLITE = 'src/storage/sqlite.ts';
const PAGES = 'src/storage/pages.ts';
const WAL_FIT = 'src/storage/wal-fit.ts';
const CALLS = 'src/mcp/request-log.ts';
const TURN_META = 'src/capture/extractors/_turn_meta.ts';
const SEARCH = 'src/mcp/tools/search-memories.ts';
const WAIT = 'src/mcp/tools/wait-for-new-turns.ts';
const MRU = 'src/mcp/tools/echo-resolve-mru.ts';
const WINDOW = 'src/mcp/internal/discovery-window.ts';
const GROUPS = 'src/mcp/internal/discovery-groups.ts';
const IDENTITY_RULES = 'src/normalize/identity.ts';
const PROJECT = 'src/project-identity.ts';
const SOURCE_APP = 'src/source-app.ts';
const APP_MIGRATION = 'src/storage/migrations/0007_source_app.sql';
const DATABASE_ID = 'src/storage/database-id.ts';
const UPGRADE = 'src/runtime/upgrade.ts';
const BACKUP = 'src/storage/backup.ts';
const RUNTIME = 'src/runtime/context-runtime.ts';
const RECEIPT = 'src/runtime/promotion-receipt.ts';
const OPERATION_LOCK = 'src/runtime/pid-lock.ts';
const PINNED = 'tools/pinned-dependencies.mjs';

const G = 'tests/guarantees/';
const LOOPBACK = `${G}loopback-only.test.ts`;
const LOGS = `${G}no-content-in-logs.test.ts`;
const CONFIG = `${G}configuration-surface.test.ts`;
const PLIST = `${G}plist-environment.test.ts`;
const MEMORY = `${G}bounded-capture-memory.test.ts`;
const LEDGER = `${G}ledger-append-only.test.ts`;
const BUDGETS = 'tests/storage/sqlite-budgets.test.ts';
const REREAD = 'tests/capture/extractors/reread.test.ts';
const RECOVERY = 'tests/capture/extractors/recovery.test.ts';
const WATCHER_START = 'tests/capture/extractors/watcher-start.test.ts';
const PROJECT_LOOKUPS = 'tests/capture/extractors/project-lookups.test.ts';
const IDENTITY = `${G}identity.test.ts`;
const DISCOVERY = 'tests/mcp/discovery-groups.test.ts';
const PROJECT_RULE = 'tests/storage/project-rule-conformance.test.ts';
const SEARCH_SCAN = 'tests/mcp/bounded-search.test.ts';
const SEARCH_COMPLETE = `${G}search-complete.test.ts`;
const TEXT_SCAN = 'tests/storage/text-scan.test.ts';
const SCANS = 'tests/mcp/sparse-storage-consumers.test.ts';
const MATCH = 'tests/mcp/wire-shape/match.test.ts';
const CLAUDE_CAPTURE = 'tests/capture/extractors/claude-code.test.ts';
const SAME_TURN = 'tests/capture/extractors/same-turn.test.ts';
const UPGRADES = 'tests/runtime/upgrade.test.ts';
const INSTALLS = 'tests/runtime/install.test.ts';
const BACKUPS = 'tests/storage/backup.test.ts';

const AGENTS_LOOPBACK = 'AGENTS.md: "The runtime binds loopback only"';
const AGENTS_LOGS = 'AGENTS.md: "Never put product credentials in this package, its plist, logs, or evidence"';
const AGENTS_CONFIG = 'AGENTS.md: "reads only `ECHO_CONTEXT_*` configuration"';
const AGENTS_MEMORY = 'AGENTS.md: "Keep query/startup memory bounded regardless of database or source-history size"';
const AGENTS_CHECKPOINT = 'AGENTS.md: "New capture adapters need durable checkpoints and capped/coalesced work"';
const AGENTS_FAILBACK = 'AGENTS.md: "fail back automatically before claiming health"';
const OWNER_REPLAY = 'Owner decision 4: "A bare file touch must never duplicate history … genuinely new or changed content stays discoverable"';
const OWNER_ARTIFACT = 'Owner decision 6: "Preserve exact-artifact verification"';
const RESTORE_RULE = 'README, "Restore: going back": nothing writes over the database without first copying its files aside as they are; a verified restore is not repeated; what the return needs is checked first';
const OWNER_UPGRADE = 'Owner decision 6: "one installation, one active daemon, one database … verified backup and recovery"';
const OWNER_HOST = 'Owner decision 1: "Fix Host validation"';
const OWNER_SENSITIVE = 'Owner principle: "Protect credentials, payment card numbers, SSNs and similar"';
const OWNER_EVIDENCE = 'Owner principle: "Preserve the original evidence and let the consuming agent decide its relevance"';
const OWNER_QUESTIONS = 'Owner decision 3: "keep useful open-question information as structured evidence … without keeping a ranking system for it"';
const README_LEDGER = 'README: "The event ledger remains append-only"';
const OWNER_IDENTITY = 'Owner decision 5: "a turn is one logical conversational turn even when stored as several segments … Repository identity must be the same in scoped and unscoped retrieval"';
const OWNER_ONE_OWNER = 'Owner principle: "One owner for each responsibility and piece of state … provider-agnostic core with provider-specific adapters"';

const atStart = (file, target, code) => ({ file, target, code });
const text = (file, find, replace) => ({ file, find, replace });
const ALWAYS = 'if (Date.now() > 0)';

// A re-read that knows a turn by where it sits, as a first read does.
const REREAD_BY_POSITION = [
  atStart(SHARED, 'storeJsonlTurn', 'if ($0.generation > 0) { $0 = { ...$0, generation: 0 }; }'),
];

// A scan that never looks at the request's abort signal.
const SCAN_IGNORES_CANCEL = [atStart(PAGES, 'readPages', `${ALWAYS} $2 = undefined;`)];

// A read that takes every row, whatever the bytes it already holds.
const PAGE_TAKES_ANYTHING = [atStart(SQLITE, 'pageTakes', `${ALWAYS} return true;`)];

// Two things keep a re-read from storing history again: a file is known by
// its inode alone, and a turn already stored for the file is left alone.
// Either one holds the rule by itself, so the violation removes both.
const REREAD_STORES_AGAIN = [
  atStart(SHARED, 'sameJsonlFile', `${ALWAYS} return $0 === $1;`),
  atStart(
    SHARED,
    'storeJsonlTurn',
    'if ($0.generation > 0) { $0 = { ...$0, position: [...$0.position, `generation:${$0.generation}`], generation: 0 }; }',
  ),
];

export const GUARANTEES = [
  // Loopback.
  {
    id: 'loopback-host-refused',
    rule: 'Neither configuration nor the server accepts a host that is not loopback.',
    where: AGENTS_LOOPBACK,
    violation: [atStart('src/runtime/config.ts', 'assertLoopbackHost', `${ALWAYS} return;`)],
    tests: [LOOPBACK],
    proof: 'a server asked to listen on "0.0.0.0" refuses',
  },
  {
    id: 'loopback-server-default',
    rule: 'A server started without a host listens on 127.0.0.1.',
    where: AGENTS_LOOPBACK,
    violation: [text(SERVER, "options.host ?? '127.0.0.1'", "options.host ?? '0.0.0.0'")],
    tests: ['tests/mcp/server.test.ts'],
    proof: 'boots on an ephemeral port',
  },
  {
    id: 'loopback-socket',
    rule: 'The socket the daemon listens on is bound to the loopback address, not to every interface.',
    where: AGENTS_LOOPBACK,
    violation: [text(SERVER, 'httpServer.listen(requestedPort, host);', 'httpServer.listen(requestedPort);')],
    tests: [LOOPBACK],
    proof: 'opens no listening socket on any other address',
  },
  {
    id: 'host-header',
    rule: 'Every route refuses a request whose Host is not this loopback endpoint.',
    where: OWNER_HOST,
    violation: [
      text(
        SERVER,
        'const requestHost = req.headers.host;',
        'const requestHost = `127.0.0.1:${boundPort}`;',
      ),
    ],
    tests: ['tests/mcp/host-header.test.ts'],
    proof: 'under a Host that is not this loopback endpoint',
  },
  {
    id: 'routes-three-only',
    rule: 'Only /healthz, /mcp and /mcp/recent-calls are routed: any other path is refused, whatever it sends.',
    where: 'Owner decision 1: "`/v1` may go … Keep MCP and the health endpoints"',
    violation: [text(SERVER, "      if (url.pathname !== '/mcp') {", "      if (url.pathname === '/favicon.ico') {")],
    tests: ['tests/mcp/host-header.test.ts'],
    proof: 'from a loopback client with 404',
  },

  // Logs and the record of recent calls.
  {
    id: 'logs-session-line',
    rule: 'A session line never reaches the log, at debug level either.',
    where: AGENTS_LOGS,
    violation: [
      atStart(CODEX, 'parseLine', "log.debug('line', { line: $0 });"),
      atStart(CLAUDE, 'parseLine', "log.debug('line', { line: $0 });"),
    ],
    tests: [LOGS],
    proof: 'captures both providers',
  },
  {
    id: 'logs-codex-parse-error',
    rule: 'A malformed Codex line is not logged through the parser\'s error message.',
    where: AGENTS_LOGS,
    violation: [
      text(
        CODEX,
        '    raw = JSON.parse(line);\n  } catch {\n    return null;',
        "    raw = JSON.parse(line);\n  } catch (err) {\n    log.warn('parse_failed', { message: (err as Error).message });\n    return null;",
      ),
    ],
    tests: [LOGS],
    proof: 'captures both providers',
  },
  {
    id: 'logs-claude-malformed-line',
    rule: 'A malformed Claude Code session line never reaches the log.',
    where: AGENTS_LOGS,
    violation: [text(CLAUDE, 'classification: "malformed_json",', 'classification: "malformed_json", line,')],
    tests: [LOGS],
    proof: 'captures both providers',
  },
  {
    id: 'logs-captured-turn',
    rule: 'Storing a captured turn never logs it, for either provider.',
    where: AGENTS_LOGS,
    violation: [
      atStart(
        'src/capture/pipeline-core.ts',
        'processCandidateWithPolicy',
        "log.info('candidate', { candidate: $0 });",
      ),
    ],
    tests: [LOGS],
    proof: 'captures both providers',
  },
  {
    id: 'logs-refused-source',
    rule: 'A refused capture event is logged by the kind of its source, not by its source.',
    where: AGENTS_LOGS,
    violation: [
      text(
        'src/capture/pipeline-core.ts',
        "log.warn('rejected', { reason: 'invalid_timestamp', kind: sourceKind(shaped.event.source) });",
        "log.warn('rejected', { reason: 'invalid_timestamp', source: shaped.event.source });",
      ),
    ],
    tests: ['tests/capture/pipeline.test.ts'],
    proof: 'logs a warn line naming the rejection reason and the kind of source',
  },
  {
    id: 'logs-unrouted-body',
    rule: 'A request to a path that is not routed is refused without its body being read or logged.',
    where: AGENTS_LOGS,
    violation: [
      text(
        SERVER,
        "      if (url.pathname !== '/mcp') {",
        "      if (url.pathname !== '/mcp') { process.stdout.write(`${JSON.stringify(await readJsonBody(req))}\n`);",
      ),
    ],
    tests: [LOGS],
    proof: 'refuses an unrouted or malformed request',
  },
  {
    id: 'logs-tool-arguments',
    rule: 'The record of recent tool calls never holds the text of an argument.',
    where: AGENTS_LOGS,
    violation: [text(CALLS, "source_present: isPresent(obj['source']),", "source: stringValue(obj['source']),")],
    tests: [LOGS],
    proof: 'records no argument text for any argument of any tool',
  },
  {
    id: 'logs-tool-error',
    rule: 'The record of recent tool calls never holds the message of an error.',
    where: AGENTS_LOGS,
    violation: [
      text(CALLS, 'content_text_length: message.length,', 'content_text_length: message.length, message,'),
    ],
    tests: [LOGS],
    proof: 'records no text of an error or a result of search_memories',
  },

  // The plist, configuration and stored credentials.
  {
    id: 'plist-credential',
    rule: 'The launchd plist carries no variable from the installing shell.',
    where: AGENTS_LOGS,
    violation: [
      text(
        LAUNCHD,
        '  if (config.identity.instanceNonce !== null) {\n    entries.push',
        "  if (process.env['ANTHROPIC_AUTH_TOKEN']) entries.push(['ANTHROPIC_AUTH_TOKEN', process.env['ANTHROPIC_AUTH_TOKEN']]);\n  if (config.identity.instanceNonce !== null) {\n    entries.push",
      ),
    ],
    tests: [PLIST],
    proof: 'is exactly the document below',
  },
  {
    id: 'plist-log-file',
    rule: 'The service logs to no file that nothing rotates.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        LAUNCHD,
        '    <key>StandardOutPath</key>\n    <string>/dev/null</string>',
        '    <key>StandardOutPath</key>\n    <string>/tmp/echo-context.log</string>',
      ),
    ],
    tests: [PLIST],
    proof: 'is exactly the document below',
  },
  {
    id: 'record-credential',
    rule: 'An upgrade record holds the failure, not the shell environment.',
    where: AGENTS_LOGS,
    violation: [
      text(
        UPGRADE,
        '      record.error = errorMessage(err);',
        '      record.error = `${errorMessage(err)} env=${JSON.stringify(process.env)}`;',
      ),
    ],
    tests: [UPGRADES],
    proof: 'writes no credential of the installing shell',
  },
  {
    id: 'codex-remote-token',
    rule: 'A token embedded in a Codex session\'s git remote is not stored.',
    where: OWNER_SENSITIVE,
    violation: [
      atStart('src/git-remote.ts', 'scrubOriginUrlCredentials', `${ALWAYS} return $0?.trim() || undefined;`),
    ],
    tests: [`${G}sensitive-data.test.ts`],
    proof: 'stores and returns the git remote of a Codex session without the token',
  },
  {
    id: 'config-echo-home',
    rule: 'Configuration is read only from ECHO_CONTEXT_* variables.',
    where: AGENTS_CONFIG,
    violation: [text('src/runtime/config.ts', "env['ECHO_CONTEXT_HOME'] ??", "env['ECHO_CONTEXT_HOME'] ?? env['ECHO_HOME'] ??")],
    tests: [CONFIG],
    proof: 'ignores look-alike variables',
  },
  {
    id: 'config-direct-read',
    rule: 'No code outside the resolvers reads another variable of the process environment.',
    where: AGENTS_CONFIG,
    violation: [
      atStart('src/runtime/context-runtime.ts', 'startContextRuntime', "void process.env['CODEX_HOME'];"),
    ],
    tests: [CONFIG],
    proof: 'reads the process environment nowhere else',
  },
  {
    id: 'config-log-level',
    rule: 'The log level is an ECHO_CONTEXT_* variable.',
    where: AGENTS_CONFIG,
    violation: [text('src/logging/index.ts', 'process.env.ECHO_CONTEXT_LOG_LEVEL', 'process.env.ECHO_LOG_LEVEL')],
    tests: [CONFIG],
    proof: 'reads the process environment nowhere else',
  },

  // The ledger.
  {
    id: 'ledger-replay-overwrites',
    rule: 'A replayed event never replaces its stored row: the first write wins.',
    where: README_LEDGER,
    violation: [
      atStart(
        SQLITE,
        'SqliteStorage.append',
        "if ($1?.dedupeKey !== undefined) { this.db.prepare('DELETE FROM events WHERE id = ?').run(eventIdForDedupeKey($1.dedupeKey)); }",
      ),
    ],
    tests: [LEDGER],
    proof: 'storage keeps the first write when an event is replayed',
  },
  {
    id: 'ledger-conflict-updates',
    rule: 'An insert that meets a stored id changes nothing.',
    where: README_LEDGER,
    violation: [
      text(SQLITE, 'ON CONFLICT(id) DO NOTHING', 'ON CONFLICT(id) DO UPDATE SET content = excluded.content, metadata = excluded.metadata'),
      text(
        SQLITE,
        'if (dedupe && this.eventIdExistsStmt.get(id) !== undefined) return id;',
        'if (dedupe && this.eventIdExistsStmt.get(id) === null) return id;',
      ),
    ],
    tests: [LEDGER],
    proof: 'keeps every stored row unchanged through restarts',
  },

  // Bounded memory.
  {
    id: 'memory-tail-read',
    rule: 'One read of a session file is capped.',
    where: AGENTS_MEMORY,
    violation: [text(SHARED, '      unreadLength,\n      MAX_JSONL_READ_BYTES,', '      unreadLength,')],
    tests: ['tests/capture/extractors/_shared.test.ts'],
    proof: 'never materializes more than one JSONL byte page',
  },
  {
    id: 'memory-file-cache',
    rule: 'The per-file cache of a capture adapter is capped however many session files exist.',
    where: AGENTS_MEMORY,
    violation: [atStart(SHARED, 'createBoundedResourceCache', `${ALWAYS} return new Map();`)],
    tests: [MEMORY],
    proof: 'keeps at most the capped number of session files in memory',
  },
  {
    id: 'memory-project-cache',
    rule: 'The projects a capture adapter remembers are capped however many directories sessions ran in.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        LIFECYCLE,
        'const projects = createBoundedResourceCache<RememberedProject>();',
        'const projects = new Map<string, RememberedProject>();',
      ),
    ],
    tests: [PROJECT_LOOKUPS],
    proof: 'are capped however many directories sessions ran in',
  },
  {
    id: 'memory-every-file-kept',
    rule: 'A capture adapter keeps nothing else that grows by one entry for every session file.',
    where: AGENTS_MEMORY,
    violation: [
      atStart(
        SHARED,
        'createBoundedResourceCache',
        `${ALWAYS} { const bounded = new BoundedLruMap<string, V>(MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES); const every = new Map<string, V>(); const set = bounded.set.bind(bounded); bounded.set = (key, value) => { every.set(key, value); return set(key, value); }; return bounded; }`,
      ),
    ],
    tests: [MEMORY],
    proof: 'keeps at most the capped number of session files in memory',
  },
  {
    id: 'memory-boot-scan',
    rule: 'Startup handles each session file as it is found; it does not list the tree first.',
    where: AGENTS_MEMORY,
    violation: [
      atStart(
        SHARED,
        'bootScanJsonl',
        `${ALWAYS} { const all: string[] = []; for await (const path of discoverJsonlPaths($0)) all.push(path); for (const path of all) { if ((await $1(path)) === false) break; } return true; }`,
      ),
    ],
    tests: [MEMORY],
    proof: 'handles the first session file before it has listed the rest of the tree',
  },
  {
    id: 'memory-directory-read',
    rule: 'A directory of session files is read a few entries at a time.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        SHARED,
        '  for await (const entry of dir) {\n    const path = join(prefix, entry.name);',
        '  const entries = [];\n  for await (const entry of dir) entries.push(entry);\n  for (const entry of entries) {\n    const path = join(prefix, entry.name);',
      ),
    ],
    tests: [MEMORY],
    proof: 'reads a directory of many session files a few entries at a time',
  },
  {
    id: 'memory-branch-cache',
    rule: 'The working-directory caches are capped however many directories sessions run in.',
    where: AGENTS_MEMORY,
    violation: [
      text('src/capture/git-state.ts', 'const CACHE_MAX_ENTRIES = 256;', 'const CACHE_MAX_ENTRIES = Number.MAX_SAFE_INTEGER;'),
    ],
    tests: [MEMORY],
    proof: 'forgets the branch of the oldest directory',
  },
  {
    id: 'page-byte-budget',
    rule: 'A page of a query never holds more than its byte budget.',
    where: AGENTS_MEMORY,
    violation: PAGE_TAKES_ANYTHING,
    tests: [BUDGETS],
    proof: 'page holds what fits its byte budget and the next page has the rest',
  },
  {
    id: 'fetch-byte-budget',
    rule: 'A fetch by id never returns more than its byte budget, and says which ids it left.',
    where: AGENTS_MEMORY,
    violation: PAGE_TAKES_ANYTHING,
    tests: [BUDGETS],
    proof: 'a fetch by id returns what fits its byte budget and says which ids remain',
  },
  {
    id: 'event-budget-refused',
    rule: 'A stored event over the event budget is refused, never loaded, by a query and by a fetch by id.',
    where: AGENTS_MEMORY,
    violation: [
      atStart(SQLITE, 'refuseOverBudget', `${ALWAYS} return;`),
    ],
    tests: [BUDGETS],
    proof: 'refuses a stored event over the event budget in a query and in a fetch by id',
  },
  {
    id: 'event-budget-metadata-unread',
    rule: 'A filter does not read metadata that is over the event budget; the row is refused.',
    where: AGENTS_MEMORY,
    violation: [
      text(SQLITE, 'COALESCE(octet_length(e.metadata), 0) > ${STORAGE_PAYLOAD_PAGE_BYTES}', '0 > ${STORAGE_PAYLOAD_PAGE_BYTES}'),
    ],
    tests: [BUDGETS],
    proof: 'refuses a stored event whose metadata is over the event budget',
  },
  {
    id: 'page-scan-budget',
    rule: 'One query inspects a bounded number of rows, then ends its page with a cursor.',
    where: AGENTS_MEMORY,
    violation: [atStart(SQLITE, 'scanEnds', `${ALWAYS} $2 = 0;`)],
    tests: [BUDGETS],
    proof: 'ends a sparse source-prefix scan at the scan budget with a cursor to read on from',
  },
  {
    id: 'page-full-stops',
    rule: 'A page that has its rows stops reading; it does not look for the next match.',
    where: AGENTS_MEMORY,
    violation: [atStart(SQLITE, 'scanEnds', `${ALWAYS} { if ($0 === $1) { $1 += 1; } }`)],
    tests: [BUDGETS],
    proof: 'stops scanning when a page is full',
  },
  {
    id: 'page-exactly-once',
    rule: 'Paging returns every matching row exactly once, through rows that share a timestamp and rows stored between pages.',
    where: AGENTS_MEMORY,
    violation: [
      atStart(
        SQLITE,
        'buildEventScan',
        `if ($0?.cursor !== undefined) { $0 = { ...$0, cursor: { ...$0.cursor, id: $0.order === 'asc' ? '\\uffff' : '' } }; }`,
      ),
    ],
    tests: [BUDGETS],
    proof: 'pages every matching row exactly once',
  },
  {
    id: 'page-seeks-cursor',
    rule: 'A page deep in a time range seeks to its cursor; it does not step over the rows before it.',
    where: AGENTS_MEMORY,
    violation: [
      text(SQLITE, 'if (since !== undefined && (descending || !cursorIsTighter)) {', 'if (since !== undefined) {'),
      text(SQLITE, 'if (until !== undefined && (!descending || !cursorIsTighter)) {', 'if (until !== undefined) {'),
    ],
    tests: [BUDGETS],
    proof: 'seeks to the cursor',
  },
  {
    id: 'page-index-order',
    rule: 'A query steps rows in index order; it never sorts the rows it might return.',
    where: AGENTS_MEMORY,
    violation: [text(SQLITE, 'FROM events e INDEXED BY ${index}', 'FROM events e NOT INDEXED -- ${index}')],
    tests: [BUDGETS],
    proof: 'steps every query in index order',
  },
  {
    id: 'memory-request-body',
    rule: 'A request body over the limit is refused, not read.',
    where: AGENTS_MEMORY,
    violation: [
      text(SERVER, 'const MAX_BODY_BYTES = 4 * 1024 * 1024;', 'const MAX_BODY_BYTES = Number.MAX_SAFE_INTEGER;'),
    ],
    tests: [`${G}request-body-limit.test.ts`],
    proof: 'is refused on the MCP route',
  },

  // A tool that scans to the end of its range.
  {
    id: 'scan-search-matches-only',
    rule: 'A search that scans to the end of its range keeps only the rows that match.',
    where: AGENTS_MEMORY,
    violation: [
      text(SEARCH, 'if (query !== undefined) filter.text = query;', ''),
    ],
    tests: [SEARCH_SCAN],
    proof: 'scans a long range to its end in one call',
  },
  {
    id: 'scan-search-one-result',
    rule: 'A search keeps no more matches than one result holds, however large the limit.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        SEARCH,
        '      if (bytes > room) {',
        '      if (bytes > Number.MAX_SAFE_INTEGER) {',
      ),
    ],
    tests: [SEARCH_SCAN],
    proof: 'keeps one result of matches, however large the limit',
  },
  {
    id: 'search-match-is-finding-sized',
    rule: 'A search match carries the row\'s text and the metadata that identifies it; lists, nested records and long text are named, not sent, unless whole metadata is asked for.',
    where: OWNER_EVIDENCE,
    violation: [
      text(
        'src/mcp/wire-shape/match.ts',
        "      (typeof value === 'string' && value.length <= IDENTIFYING_VALUE_MAX_CHARS);",
        "      typeof value === 'string' || typeof value === 'object';",
      ),
    ],
    tests: ['tests/mcp/tools/search-memories.test.ts'],
    proof: 'carries short scalar metadata only by default',
  },
  {
    id: 'scan-search-page-rows',
    rule: 'A search reads storage a bounded page at a time, however large the limit.',
    where: AGENTS_MEMORY,
    violation: [
      text(SEARCH, ': Math.min(limitApplied + 1, SEARCH_SCAN_PAGE_ROWS);', ': limitApplied + 1;'),
    ],
    tests: [SEARCH_SCAN],
    proof: 'keeps one result of matches, however large the limit',
  },
  {
    id: 'scan-search-manifest-pages',
    rule: 'A search of Granola signals reads a bounded number of manifest pages, however many manifests are stored.',
    where: AGENTS_MEMORY,
    violation: [
      text(SEARCH, 'if (pagesRead === SEARCH_MANIFEST_MAX_PAGES) {', 'if (pagesRead === Number.MAX_SAFE_INTEGER) {'),
    ],
    tests: [SEARCH_SCAN],
    proof: 'reads a bounded number of manifest pages',
    byTimeout: true,
  },
  {
    id: 'scan-clusters-rows',
    rule: 'Discovery keeps a bounded number of rows, however long its range.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        WINDOW,
        "if (observations.length >= WINDOW_MAX_ROWS) return 'rows';",
        "if (observations.length >= Number.MAX_SAFE_INTEGER) return 'rows';",
      ),
    ],
    tests: [SCANS],
    proof: 'caps retained raw observations during an inherited-copy flood',
  },
  {
    id: 'scan-clusters-bytes',
    rule: 'Discovery keeps a bounded number of stored bytes, however few rows hold them.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        WINDOW,
        "if (retainedBytes + storedBytes > WINDOW_MAX_STORED_BYTES) return 'bytes';",
        "if (retainedBytes + storedBytes > Number.MAX_SAFE_INTEGER) return 'bytes';",
      ),
    ],
    tests: [SCANS],
    proof: 'caps retained raw bytes even when row count is small',
  },
  {
    id: 'scan-clusters-delayed-lane',
    rule: 'Looking for late-captured rows reads a bounded number of pages after the window, not the rest of the ledger.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        WINDOW,
        "await scanLane({ ...scope, since: until, order: 'asc' }, DELAYED_LANE_MAX_PAGES)",
        "await scanLane({ ...scope, since: until, order: 'asc' })",
      ),
    ],
    tests: [SCANS],
    proof: 'does not let 4,001 newer observations starve a historical on-time target',
  },
  {
    id: 'scan-wait-one-source',
    rule: 'wait_for_new_turns holds the rows of one source at a time, however many it is given.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        WAIT,
        '  for (const filter of filters) {\n    results.push(await queryPollSource(storage, filter, signal));\n  }',
        '  results.push(\n    ...(await Promise.all(filters.map((filter) => queryPollSource(storage, filter, signal)))),\n  );',
      ),
    ],
    tests: [SCANS],
    proof: 'wait_for_new_turns reads one source at a time',
  },
  {
    id: 'scan-mru-one-source',
    rule: 'echo_resolve_mru holds the rows of one source at a time, however many it is given.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        MRU,
        '  for (const entry of uniqueSources) {\n    result[entry] = SOURCE_APP_SET.has(entry)\n      ? await resolveAppNameEntry(storage, entry, repoPath, signal)\n      : await resolveLiteralSourceEntry(storage, entry, repoPath, signal);\n  }',
        '  await Promise.all(\n    uniqueSources.map(async (entry) => {\n      result[entry] = SOURCE_APP_SET.has(entry)\n        ? await resolveAppNameEntry(storage, entry, repoPath, signal)\n        : await resolveLiteralSourceEntry(storage, entry, repoPath, signal);\n    }),\n  );',
      ),
    ],
    tests: [SCANS],
    proof: 'echo_resolve_mru reads one source at a time',
  },
  {
    id: 'scan-no-bodies',
    rule: 'wait_for_new_turns and echo_resolve_mru load no event body: they return none.',
    where: AGENTS_MEMORY,
    violation: [atStart(SQLITE, 'buildEventScan', `${ALWAYS} $0 = { ...$0, headers_only: false };`)],
    tests: [SCANS],
    proof: 'wait_for_new_turns and echo_resolve_mru load no event body',
  },
  {
    id: 'scan-yields-between-pages',
    rule: 'A reader of many pages lets other requests run between two of them.',
    where: AGENTS_MEMORY,
    violation: [
      text(PAGES, 'await new Promise<void>((resolve) => setImmediate(resolve));', 'await Promise.resolve();'),
    ],
    tests: ['tests/storage/pages.test.ts'],
    proof: 'lets other work run between two pages',
  },
  {
    id: 'cancel-search',
    rule: 'A cancelled search stops its scan at the next page.',
    where: AGENTS_MEMORY,
    violation: SCAN_IGNORES_CANCEL,
    tests: [SEARCH_SCAN],
    proof: 'stops between pages when the request is cancelled',
  },
  {
    id: 'cancel-on-disconnect',
    rule: 'A request whose client has disconnected is cancelled.',
    where: AGENTS_MEMORY,
    violation: [text(SERVER, 'if (!res.writableFinished) void mcp.close();', '')],
    tests: ['tests/mcp/client-disconnect.test.ts'],
    proof: 'stops the scan of',
  },
  {
    id: 'release-checks-first',
    rule: 'A commit that fails a release check is never packed.',
    where: 'README.md, Beta release gate',
    violation: [
      text(
        'tools/beta-release-gate.mjs',
        "for (const { executable, argv } of plan.checks) run(executable, argv, { capture: 'inherit' });",
        'void plan.checks;',
      ),
    ],
    tests: ['tests/governance/release-stage.test.ts'],
    proof: 'packs nothing when verify:guarantees fails',
  },
  {
    id: 'search-complete-subject',
    rule: 'A search finds a derived row by its subject.',
    where: OWNER_EVIDENCE,
    violation: [text(SQLITE, "e.source LIKE 'derived:%'", "e.source LIKE 'none:%'")],
    tests: [SEARCH_COMPLETE],
    proof: 'agrees with a plain reading of every row',
  },
  {
    id: 'search-complete-case',
    rule: 'A search ignores case in every alphabet, not only in ASCII.',
    where: OWNER_EVIDENCE,
    violation: [
      text(
        SQLITE,
        'value.toLowerCase().includes(lowerCaseText as string)',
        'value.replace(/[A-Z]/g, (c) => c.toLowerCase()).includes(lowerCaseText as string)',
      ),
    ],
    tests: [SEARCH_COMPLETE],
    proof: 'agrees with a plain reading of every row',
  },
  {
    id: 'search-complete-pages',
    rule: 'Following the cursor of a search returns every match, none twice and none skipped.',
    where: OWNER_EVIDENCE,
    violation: [text(SEARCH, '      last = row;', '      last ??= row;')],
    tests: [SEARCH_COMPLETE],
    proof: 'agrees with a plain reading of every row',
  },
  {
    id: 'text-before-metadata',
    rule: 'A search for text reads the metadata only of rows that have the text.',
    where: AGENTS_MEMORY,
    violation: [text(SQLITE, 'THEN 0 ELSE ${postFilterSql} END`;', 'THEN (${postFilterSql}) * 0 ELSE ${postFilterSql} END`;')],
    tests: [TEXT_SCAN],
    proof: 'does not read the metadata of a row whose text does not match',
  },
  {
    id: 'text-page-bytes',
    rule: 'One page of a search for text reads a bounded number of bytes, matched or not.',
    where: AGENTS_MEMORY,
    violation: [
      text(SQLITE, '(scan.readsContent && inspected.stored_bytes >= STORAGE_QUERY_STORED_BYTES)', 'false'),
    ],
    tests: [TEXT_SCAN],
    proof: 'ends a page once it has read its fill of bytes',
  },
  {
    id: 'cancel-clusters',
    rule: 'A cancelled discovery stops its scan at the next page.',
    where: AGENTS_MEMORY,
    violation: SCAN_IGNORES_CANCEL,
    tests: [SCANS],
    proof: 'cluster discovery stops between windows when the request is cancelled',
  },
  {
    id: 'cancel-wait',
    rule: 'A cancelled wait_for_new_turns stops its scan at the next page.',
    where: AGENTS_MEMORY,
    violation: SCAN_IGNORES_CANCEL,
    tests: [SCANS],
    proof: 'wait_for_new_turns stops between windows when the request is cancelled',
  },
  {
    id: 'cancel-mru',
    rule: 'A cancelled echo_resolve_mru stops its scan at the next page.',
    where: AGENTS_MEMORY,
    violation: SCAN_IGNORES_CANCEL,
    tests: [SCANS],
    proof: 'echo_resolve_mru stops between windows when the request is cancelled',
  },

  // One atom larger than a result.
  {
    id: 'atom-under-ceiling',
    rule: 'An atom larger than one result is returned under the result ceiling.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        'src/mcp/tools/get-atoms.ts',
        'atom = projectAtom(event, fieldsSet, room - (jsonByteLength(bare) + 1) + clippedBytes);',
        'atom = projectAtom(event, fieldsSet, Number.MAX_SAFE_INTEGER + clippedBytes * 0);',
      ),
    ],
    tests: ['tests/mcp/get-atoms.test.ts'],
    proof: 'stays under the ceiling and marks the clip',
  },
  {
    id: 'atom-structure-kept',
    rule: 'An atom shortened to fit a result loses its largest strings first, and keeps its structure and small values.',
    where: OWNER_EVIDENCE,
    violation: [
      text('src/mcp/wire-shape/clip.ts', '  strings.sort((a, b) => b.size - a.size);', '  strings.length = 0;'),
    ],
    tests: [MATCH],
    proof: 'elides the largest metadata strings first and keeps structure and small neighbours',
  },
  {
    id: 'atom-metadata-cut-marked',
    rule: 'Metadata shortened to fit a result is named in `truncations`.',
    where: OWNER_EVIDENCE,
    violation: [text('src/mcp/wire-shape/match.ts', "    m.truncations.push('metadata');\n", '')],
    tests: [MATCH],
    proof: 'elides the largest metadata strings first and keeps structure and small neighbours',
  },
  {
    id: 'atom-content-cut-marked',
    rule: 'Content shortened to fit a result is named in `truncations`.',
    where: OWNER_EVIDENCE,
    violation: [text('src/mcp/wire-shape/match.ts', "    m.truncations.push('content');\n", '')],
    tests: [MATCH],
    proof: 'gives content the room metadata leaves',
  },

  {
    id: 'atoms-memory-one-row',
    rule: 'get_atoms holds one stored row and one result at a time, however many IDs it is given: it reads each body alone, and none past the page.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        'src/mcp/tools/get-atoms.ts',
        '  const readBody = async (id: string): Promise<CaptureEvent | undefined> =>\n    (await storage.getByIds([id])).events[0];',
        '  const bodies = new Map<string, CaptureEvent>();\n  for (let unread: readonly string[] = atom_ids; unread.length > 0; ) {\n    const read = await storage.getByIds(unread);\n    for (const body of read.events) bodies.set(body.id, body);\n    unread = read.remaining;\n  }\n  const readBody = async (id: string): Promise<CaptureEvent | undefined> => bodies.get(id);',
      ),
    ],
    tests: ['tests/mcp/get-atoms.test.ts'],
    proof: 'reads one row at a time and no row past the page',
  },
  {
    id: 'reach-whole-atom',
    rule: 'Nothing stored is out of reach of the tools: a turn larger than one result, tool calls and thinking included, is read whole through get_atoms.',
    where: OWNER_EVIDENCE,
    violation: [
      text(
        'src/mcp/tools/get-atoms.ts',
        '      next_offset: whole < text.length ? whole : null,',
        '      next_offset: null,',
      ),
    ],
    tests: ['tests/mcp/get-atoms.test.ts'],
    proof: 'reads an atom larger than one result whole, piece by piece',
  },
  {
    id: 'reach-search-leaves-to-atoms',
    rule: 'What a search match leaves out of its metadata is returned by get_atoms.',
    where: OWNER_EVIDENCE,
    violation: [
      text(
        'src/mcp/tools/get-atoms.ts',
        "  const wantMetadata = fields === undefined || fields.has('metadata');",
        "  const wantMetadata = fields === undefined;",
      ),
    ],
    tests: ['tests/mcp/tools/search-memories.test.ts'],
    proof: 'names what get_atoms holds',
  },

  // Capture: what a turn's event holds.
  {
    id: 'capture-tool-output-whole',
    rule: 'A tool output is stored whole.',
    where: OWNER_EVIDENCE,
    violation: [
      atStart(
        TURN_META,
        'buildToolCall',
        'if ($0.outputRaw !== undefined) $0 = { ...$0, outputRaw: $0.outputRaw.slice(0, 4_000) };',
      ),
    ],
    tests: [REREAD],
    proof: 'when an older build stored its tool output cut short',
  },
  {
    id: 'capture-over-budget-stored',
    rule: 'An event over the storage event budget is shortened and stored, and capture reads on.',
    where: AGENTS_CHECKPOINT,
    violation: [atStart(TURN_META, 'fitEventBudget', `${ALWAYS} return false;`)],
    tests: [CLAUDE_CAPTURE],
    proof: "shortens only the longest tool args of a turn that storage's event budget would reject",
  },
  {
    id: 'capture-over-budget-by-overage',
    rule: 'An event over the storage event budget loses only what it is over by.',
    where: OWNER_EVIDENCE,
    violation: [
      text(
        TURN_META,
        'const room = stored(longest.length) - over - FIT_SLACK;',
        'const room = Math.min(4_000, stored(longest.length) - over - FIT_SLACK);',
      ),
    ],
    tests: [CLAUDE_CAPTURE],
    proof: "shortens only the longest tool args of a turn that storage's event budget would reject",
  },

  // Capture: checkpoints and re-reads.
  {
    id: 'checkpoint-durable',
    rule: 'Capture saves a durable checkpoint, for either provider.',
    where: AGENTS_CHECKPOINT,
    violation: [
      atStart(
        SQLITE,
        'SqliteStorage.upsertCaptureCheckpoint',
        `${ALWAYS} return { ...$0, partition: $0.partition ?? '', state: $0.state ?? {} };`,
      ),
    ],
    tests: ['tests/capture/segment-design.test.ts'],
    proof: 'tool-only stretches, repeated identical text, and one reply over the text budget',
  },
  {
    id: 'kill-no-turn-repeated',
    rule: 'A pass killed at any storage write is resumed without storing a turn twice, for either provider.',
    where: AGENTS_CHECKPOINT,
    violation: [atStart(LIFECYCLE, 'turnPosition', '$0 = `${$0}#${Date.now()}`;')],
    tests: [RECOVERY],
    proof: 'resumes a pass killed at any of its storage writes without losing or repeating a turn',
  },
  {
    id: 'kill-no-turn-lost',
    rule: 'A pass killed at any storage write is resumed from its last durable position, not from where its page ended, for either provider.',
    where: AGENTS_CHECKPOINT,
    violation: [
      text(
        LIFECYCLE,
        '      offset: cur.offset,\n      session: cur.session,',
        '      offset: replayThrough ?? cur.offset,\n      session: cur.session,',
      ),
    ],
    tests: [RECOVERY],
    proof: 'resumes a pass killed at any of its storage writes without losing or repeating a turn',
  },
  {
    id: 'kill-replay-reads-on',
    rule: 'After the page of a killed pass is replayed, the rest of the file is read at once, whether or not the replay stored anything.',
    where: AGENTS_CHECKPOINT,
    violation: [text(SHARED, 'readShort = (await handle(path)) === true;', 'await handle(path);')],
    tests: [RECOVERY],
    proof: 'reads on to the end of the file after replaying a page of a killed pass',
  },
  {
    id: 'watcher-start-window',
    rule: 'A session file written just after the watcher is created is stored without waiting for the one-minute check.',
    where: OWNER_REPLAY,
    violation: [text(SHARED, 'emitter.emit("armed", armedAt)', 'emitter.emit("never", armedAt)')],
    tests: [WATCHER_START],
    proof: 'written just after the watcher was created',
    byTimeout: true,
  },
  {
    id: 'watcher-late-folder',
    rule: 'A provider folder that does not exist at start is watched from when it appears.',
    where: OWNER_REPLAY,
    violation: [text(SHARED, '  if (!arm()) {\n    lookingForFolder = setInterval', '  if (!arm() && Date.now() < 0) {\n    lookingForFolder = setInterval')],
    tests: [WATCHER_START],
    proof: 'stored soon after its folder appears',
    byTimeout: true,
  },
  {
    id: 'project-lookup-once',
    rule: 'The project of a working directory is resolved once for the session files that ran there, not once a file.',
    where: AGENTS_MEMORY,
    violation: [atStart(LIFECYCLE, 'projectIdentityOf', '$0.clear();')],
    tests: [PROJECT_LOOKUPS],
    proof: 'is resolved once for the session files that ran there',
  },
  {
    id: 'project-guess-not-remembered',
    rule: 'A project guessed because git gave no answer is not remembered for the other session files of that directory.',
    where: 'Owner decision 5: "Repository identity must be the same in scoped and unscoped retrieval"',
    violation: [text(LIFECYCLE, '  if (resolved.git_answered) {', '  {')],
    tests: [PROJECT_LOOKUPS],
    proof: 'is not remembered for the other session files that ran there',
  },
  {
    id: 'rewrite-stored',
    rule: 'A turn rewritten in place is stored again, not dropped as a duplicate.',
    where: OWNER_REPLAY,
    violation: [atStart(SAID, 'saidKey', "$0 = { ...$0, content: '' };")],
    tests: [REREAD],
    proof: 'stores only the changed turn',
  },
  {
    id: 'rewrite-tool-calls-stored',
    rule: "A change to only a turn's tool calls or thinking is stored on a re-read.",
    where: OWNER_REPLAY,
    violation: [
      atStart(
        SAID,
        'saidKey',
        '$0 = { ...$0, metadata: { ...$0.metadata, tool_calls: null, thinking: null } };',
      ),
    ],
    tests: [REREAD],
    proof: 'stores a turn again when only its tool output changed',
  },
  {
    id: 'reread-cut-short-stored-whole',
    rule: 'A turn an older build stored with its tool output cut short is stored once more, whole, on a re-read.',
    where: OWNER_REPLAY,
    violation: [
      atStart(
        SAID,
        'saidKey',
        '$0 = { ...$0, metadata: { ...$0.metadata, tool_calls: null, thinking: null } };',
      ),
    ],
    tests: [REREAD],
    proof: 'when an older build stored its tool output cut short',
  },
  {
    id: 'reread-shortened-not-again',
    rule: 'A turn shortened to fit the storage event budget is not stored again on a re-read.',
    where: OWNER_REPLAY,
    violation: [
      text(SAID, '  if (whole !== undefined) return whole;\n  const said =', '  if (whole !== undefined && whole.length === 0) return whole;\n  const said ='),
    ],
    tests: [REREAD],
    proof: 'stores a turn shortened to fit storage once',
  },
  {
    id: 'reread-scrubbed-remote-not-again',
    rule: 'A turn stored with a credential in its git remote is not stored again when a re-read gives the remote scrubbed.',
    where: OWNER_REPLAY,
    violation: [atStart(SAID, 'remoteScrubbed', `${ALWAYS} return $0;`)],
    tests: [REREAD],
    proof: 'stores nothing again when the stored remote differs only by the credential in it',
  },
  {
    id: 'reread-idless-turn-kept',
    rule: 'A new turn without a turn id is stored when the only stored event that says the same has one.',
    where: OWNER_REPLAY,
    violation: [
      text(SHARED, '        row.id === undefined &&\n        !spokenFor(row) &&', '        !spokenFor(row) &&'),
    ],
    tests: [SAME_TURN],
    proof: 'stores a turn without an id when the only stored event has one, even at the same time',
  },
  {
    id: 'rewrite-moved-not-again',
    rule: 'A file rewritten in place with its positions moved stores no surviving turn again.',
    where: OWNER_REPLAY,
    violation: REREAD_BY_POSITION,
    tests: [REREAD],
    proof: "when a rewrite changes an earlier turn's length",
  },
  {
    id: 'rewrite-moved-none-lost',
    rule: 'A file rewritten in place loses no turn that now sits where another one did.',
    where: OWNER_REPLAY,
    violation: REREAD_BY_POSITION,
    tests: [REREAD],
    proof: 'stores every turn of an equal-size replacement with different content',
  },
  {
    id: 'touch-stores-nothing',
    rule: 'A file that was only touched is the same file: nothing is stored again.',
    where: OWNER_REPLAY,
    violation: REREAD_STORES_AGAIN,
    tests: [REREAD],
    proof: 'when the file is only touched',
  },
  {
    id: 'device-number-file',
    rule: 'A session file is the same file after the device number changes: nothing is read again.',
    where: OWNER_REPLAY,
    violation: REREAD_STORES_AGAIN,
    tests: [REREAD],
    proof: 'when the device number has changed since the checkpoint',
  },

  // Identity: which app, project, thread and turn a row is.
  {
    id: 'identity-app-recorded',
    rule: 'Capture records the provider\'s app on every row it stores, for either provider, so the row is found by app wherever its file is.',
    where: OWNER_ONE_OWNER,
    violation: [atStart(LIFECYCLE, 'turnMetadata', '$0 = undefined as unknown as string;')],
    tests: [IDENTITY],
    proof: 'are found by app name in every tool',
  },
  {
    id: 'identity-app-read-from-row',
    rule: 'A reader takes a row\'s app from what capture recorded, not from the shape of its path.',
    where: OWNER_ONE_OWNER,
    violation: [atStart(SOURCE_APP, 'sourceAppOf', `${ALWAYS} return legacySourceApp($0.source);`)],
    tests: [IDENTITY],
    proof: 'are found by app name in every tool',
  },
  {
    id: 'identity-app-column',
    rule: 'Storage\'s app column and the reader\'s rule give every row the same app.',
    where: OWNER_ONE_OWNER,
    violation: [text(APP_MIGRATION, "'/.codex/sessions/') > 0", "'/.codex/') > 0")],
    tests: ['tests/storage/sqlite.test.ts'],
    proof: 'upgrades the ledger 0.1.0-beta.11 leaves to one app column and one index',
  },
  {
    id: 'identity-app-indexed',
    rule: 'Asking for one app reads that app\'s rows, however many rows other apps have stored since.',
    where: AGENTS_MEMORY,
    violation: [
      text(
        SQLITE,
        'index = "idx_events_source_app_timestamp_id";\n    clauses.push("source_app = @source_app");',
        'postFilters.push("e.source_app = @source_app");',
      ),
    ],
    tests: [IDENTITY],
    proof: 'reads only that app\'s rows',
  },
  {
    id: 'identity-project-scoped-unscoped',
    rule: 'A row is in the same project whether or not the query names a repository.',
    where: OWNER_IDENTITY,
    violation: [
      text(
        WINDOW,
        'atom = normalizeEvent(event);',
        'atom = normalizeEvent(repoPath === null || event.metadata === undefined || "project_key" in event.metadata || "canonical_root" in event.metadata ? event : { ...event, metadata: { ...event.metadata, project_key: repoPath.project_key } });',
      ),
    ],
    tests: [IDENTITY],
    proof: 'is the same whether or not the query names a repository',
  },
  {
    id: 'identity-project-fallback-marked',
    rule: 'A row that stored only the directory it was observed in is marked as a fallback identity, and joins the workspace at that directory.',
    where: OWNER_IDENTITY,
    violation: [text(PROJECT, 'if (fallback) project.fallback = true;', 'if (fallback) delete project.fallback;')],
    tests: [IDENTITY],
    proof: 'joins an old row at a workspace',
  },
  {
    id: 'identity-project-sql-translation',
    rule: 'The SQL project filter reaches exactly the rows the project rule says.',
    where: OWNER_IDENTITY,
    violation: [
      text(
        SQLITE,
        "WHEN json_type(e.metadata, '$.canonical_root') IS NOT NULL",
        "WHEN json_type(e.metadata, '$.canonical_root') = 'text'",
      ),
    ],
    tests: [PROJECT_RULE],
    proof: 'reaches the rows the rule says',
  },
  {
    id: 'identity-thread-root-or-session',
    rule: 'Rows of one session share a thread whether or not each carries thread ids: a root thread and a session with the same id are one thread.',
    where: OWNER_IDENTITY,
    violation: [atStart(IDENTITY_RULES, 'threadOwner', `${ALWAYS} return $0.root_thread_id;`)],
    tests: [IDENTITY],
    proof: 'are one thread when only the session id is known',
  },
  {
    id: 'identity-project-never-borrowed',
    rule: 'A row with no project field is never given a project it does not carry, whatever else the query returns.',
    where: OWNER_IDENTITY,
    violation: [
      text(
        WINDOW,
        'atom = normalizeEvent(event);',
        'atom = normalizeEvent(event.metadata === undefined || "project_key" in event.metadata || "repo_root" in event.metadata ? event : { ...event, metadata: { ...event.metadata, project_key: rows.find((other) => other.source === event.source && typeof other.metadata?.["project_key"] === "string")?.metadata?.["project_key"] } });',
      ),
    ],
    tests: [IDENTITY],
    proof: 'a row with no project is given none',
  },
  {
    id: 'discovery-every-row-once',
    rule: 'Discovery lists every row of a window under exactly one group, in each view.',
    where: OWNER_EVIDENCE,
    violation: [
      text(GROUPS, '    group.atoms.push(atom);', '    if (group.atoms.length < 2) group.atoms.push(atom);'),
    ],
    tests: [DISCOVERY],
    proof: 'lists every row of a window under exactly one group',
  },
  {
    id: 'discovery-order-not-content',
    rule: 'Groups are ordered by their newest row, never by what the rows say.',
    where: OWNER_QUESTIONS,
    violation: [
      text(
        GROUPS,
        '    const byTime = compareTimestampInstants(right.wire.time_range.to, left.wire.time_range.to);',
        '    const byTime = Number(right.wire.unanswered_question_atom_id !== undefined) - Number(left.wire.unanswered_question_atom_id !== undefined) || compareTimestampInstants(right.wire.time_range.to, left.wire.time_range.to);',
      ),
    ],
    tests: [DISCOVERY],
    proof: 'orders groups by their newest row and never by what the rows say',
  },
  {
    id: 'discovery-question-answered',
    rule: 'A thread is said to end on an unanswered question only while its last turn by a person is the one that asked.',
    where: OWNER_QUESTIONS,
    violation: [
      text(
        GROUPS,
        "  return said?.assistant_text?.trimEnd().endsWith('?') === true ? said.id : undefined;",
        "  return (said?.assistant_text?.trimEnd().endsWith('?') === true ? said : newestFirst.find((atom) => atom.assistant_text?.trimEnd().endsWith('?') === true))?.id;",
      ),
    ],
    tests: [DISCOVERY],
    proof: 'is absent once the person has taken another turn',
  },
  {
    id: 'identity-turn-counted-once',
    rule: 'A turn stored as several segments counts as one turn.',
    where: OWNER_IDENTITY,
    violation: [
      text(
        GROUPS,
        'unique_turn_count: new Set(oldestFirst.map((atom) => turnKey(atom) ?? atom.id)).size,',
        'unique_turn_count: new Set(oldestFirst.map((atom) => atom.id ?? turnKey(atom))).size,',
      ),
    ],
    tests: [IDENTITY],
    proof: 'counts a turn stored in three segments once',
  },
  {
    id: 'identity-reread-folded',
    rule: 'A turn that a later pass over its file stored again is one segment, not two.',
    where: OWNER_REPLAY,
    violation: [
      text(
        ROW_PROVENANCE,
        "meta['parts_after'] ?? 0, versionKey(event)]",
        "meta['parts_after'] ?? 0, String(meta['source_generation'] ?? 0) + versionKey(event).slice(0, 0)]",
      ),
    ],
    tests: [IDENTITY],
    proof: 'folds a turn that a later pass over its file stored again',
  },
  {
    id: 'identity-metadata-folded',
    rule: 'A turn stored again with only its metadata changed is one segment: a reader compares text, tool calls and thinking, not all that capture stores.',
    where: OWNER_REPLAY,
    violation: [atStart(SAID, 'versionKey', `${ALWAYS} return saidKey($0);`)],
    tests: [IDENTITY],
    proof: 'lists a turn once when a later pass stored it again with only its metadata changed',
  },
  {
    id: 'identity-versions-listed',
    rule: 'Two versions of a turn stored at one place are both listed; the turn is counted once.',
    where: OWNER_REPLAY,
    violation: [
      text(ROW_PROVENANCE, "meta['parts_after'] ?? 0, versionKey(event)]", "meta['parts_after'] ?? 0, versionKey(event).slice(0, 0)]"),
    ],
    tests: [IDENTITY],
    proof: 'lists both versions of a turn stored at one place',
  },
  {
    id: 'timestamp-accepted-is-readable',
    rule: 'A tool accepts only a timestamp the query can read.',
    where: OWNER_EVIDENCE,
    violation: [
      atStart('src/mcp/util/iso8601.ts', 'isReadableWithOffset', `${ALWAYS} return ISO8601_TZ_REQUIRED_RE.test($0);`),
    ],
    tests: ['tests/mcp/util/iso8601.test.ts'],
    proof: 'are exactly those the query can read',
  },

  // One daemon, one database.
  {
    id: 'restored-backup-accepted',
    rule: 'A backup of the daemon\'s database, restored as another file, is accepted as its own.',
    where: OWNER_UPGRADE,
    violation: [
      text(DATABASE_ID, "import { existsSync } from 'node:fs';", "import { existsSync, statSync } from 'node:fs';"),
      atStart(DATABASE_ID, 'readDatabaseId', `${ALWAYS} return existsSync($0) ? String(statSync($0).ino) : null;`),
    ],
    tests: ['tests/runtime/database-identity.test.ts'],
    proof: 'accepts a backup of its database restored as another file',
  },
  {
    id: 'different-database-refused',
    rule: 'A different database at the configured path is refused and left as it was.',
    where: OWNER_UPGRADE,
    violation: [atStart(DATABASE_ID, 'readDatabaseId', `${ALWAYS} return 'the same for every database';`)],
    tests: ['tests/runtime/database-identity.test.ts'],
    proof: 'refuses a different database at the configured path',
  },
  {
    id: 'start-rehashes-package',
    rule: 'A managed start refuses package files that are not the artifact it was installed with.',
    where: 'Owner decision 6: "Preserve exact-artifact verification"',
    violation: [text(RUNTIME, '  if (exactLaunch) {\n', '  if (exactLaunch && Date.now() < 0) {\n')],
    tests: ['tests/runtime/database-identity.test.ts'],
    proof: 'refuses to start when the package files are not the artifact it was installed with',
  },
  {
    id: 'request-deadline',
    rule: 'A request that is never finished is closed at its five-second deadline.',
    where: AGENTS_MEMORY,
    violation: [text(SERVER, 'createServer({ connectionsCheckingInterval: 1_000 }, (req, res) => {', 'createServer((req, res) => {')],
    tests: ['tests/mcp/request-deadline.test.ts'],
    proof: 'closes a POST /mcp whose body stops half-way',
    byTimeout: true,
  },
  {
    id: 'provider-configuration-derived',
    rule: 'A capturing provider\'s flags and environment names are spelled from its definition.',
    where: OWNER_ONE_OWNER,
    violation: [text('src/context-adapters/registry.ts', "    toggle: 'codex',", "    toggle: 'openai',")],
    tests: ['tests/context-adapters/registry.test.ts'],
    proof: 'spell each capturing provider',
  },
  {
    id: 'second-daemon-untouched',
    rule: 'A second daemon is refused before it has touched the database the first is serving.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        'src/runtime/context-runtime.ts',
        '    databaseAuthority = acquireDatabaseAuthority(config.dbPath) ?? undefined;\n',
        '',
      ),
    ],
    tests: ['tests/runtime/database-authority.test.ts'],
    proof: 'refuses a second daemon without touching the database',
  },
  {
    id: 'pid-lock-one-holder',
    rule: 'The pid lock a live process holds is not given to a second one.',
    where: OWNER_UPGRADE,
    violation: [atStart('src/runtime/pid-lock.ts', 'isProcessAlive', `${ALWAYS} return false;`)],
    tests: ['tests/runtime/pid-lock.test.ts'],
    proof: 'holds this process id until it is released, and leaves nothing behind',
  },
  {
    id: 'wal-of-another-file-refused',
    rule: 'A daemon does not start on a database file whose write-ahead log was written for another file.',
    where: OWNER_UPGRADE,
    violation: [atStart(WAL_FIT, 'assertWalFitsDatabase', `${ALWAYS} return;`)],
    tests: ['tests/runtime/context-runtime.test.ts'],
    proof: 'refuses to start on a database file that was copied over beside the log of a killed daemon',
  },
  {
    id: 'wal-lost-block-accepted',
    rule: 'A sound database whose write-ahead log lost a block is not refused.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        WAL_FIT,
        '      if (frame.readUInt32BE(16) !== sum[0] || frame.readUInt32BE(20) !== sum[1]) break;\n',
        '',
      ),
    ],
    tests: ['tests/storage/wal-fit.test.ts'],
    proof: 'accepts a sound database whose log lost a block to a power cut',
  },
  {
    id: 'same-port-agent-refused',
    rule: 'Install and upgrade are refused while another agent of this package that names the port can start or is loaded.',
    where: OWNER_UPGRADE,
    violation: [atStart(LAUNCHD, 'assertNoOtherAgentOnPort', `${ALWAYS} return;`)],
    tests: [UPGRADES],
    proof: 'refuses while a third agent is disabled but still loaded',
  },
  {
    id: 'migration-race',
    rule: 'A migration another daemon finished first is not applied again, so the database two racing daemons leave still opens.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        'src/storage/migrate.ts',
        'if (current >= m.version) return current;',
        'if (current >= m.version && Date.now() < 0) return current;',
      ),
    ],
    tests: ['tests/storage/migrate.test.ts'],
    proof: 'applies nothing twice when the other process finishes first',
  },
  {
    id: 'one-agent-enabled',
    rule: 'Wherever an upgrade stops, at most one agent of this package starts at the next login.',
    where: OWNER_UPGRADE,
    violation: [atStart(LAUNCHD, 'disableLaunchdAgent', `${ALWAYS} return;`)],
    tests: [UPGRADES],
    proof: 'an upgrade adopting a versioned label is finished by running it again',
  },
  {
    id: 'upgrade-backup-first',
    rule: 'An upgrade does not write the database before a verified backup of it is on disk.',
    where: OWNER_UPGRADE,
    violation: [atStart(BACKUP, 'backupDatabase', `${ALWAYS} return readDatabaseState($0, { check: false });`)],
    tests: [UPGRADES],
    proof: 'takes the backup before it writes the database',
  },
  {
    id: 'upgrade-needs-backup',
    rule: 'An upgrade whose backup cannot be taken does not migrate.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        UPGRADE,
        'record.backup.holds = await backupDatabase(record.databasePath, record.backup.path);',
        'record.backup.holds = await backupDatabase(record.databasePath, record.backup.path).catch(() =>\n        readDatabaseState(record.databasePath, { check: false }),\n      );',
      ),
    ],
    tests: [UPGRADES],
    proof: 'does not migrate when the backup cannot be taken',
  },
  {
    id: 'backup-writable-before-stop',
    rule: 'An upgrade whose backup folder cannot be written is refused while the service still runs.',
    where: OWNER_UPGRADE,
    violation: [atStart(UPGRADE, 'assertBackupCanBeTaken', `${ALWAYS} return;`)],
    tests: [UPGRADES],
    proof: 'refuses, with the service still running, when the backup cannot be written',
  },
  {
    id: 'backup-checked',
    rule: 'A backup is restored only after it passes SQLite\'s check.',
    where: OWNER_UPGRADE,
    violation: [atStart(BACKUP, 'readDatabaseState', `${ALWAYS} $1 = { check: false };`)],
    tests: [BACKUPS],
    proof: 'will not restore a backup that fails SQLite',
  },
  {
    id: 'backup-recorded',
    rule: 'A restore uses only the backup the upgrade recorded.',
    where: OWNER_UPGRADE,
    violation: [atStart(BACKUP, 'sameState', `${ALWAYS} return true;`)],
    tests: [BACKUPS],
    proof: 'will not restore a backup that is not the one that was recorded',
  },
  {
    id: 'backup-bound-by-digest',
    rule: 'A return uses only the bytes the upgrade verified as its backup, and refuses others while the service runs.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    if (digestRegularFile(path).digest !== sha256) {',
        '    if (digestRegularFile(path).digest !== sha256 && Date.now() < 0) {',
      ),
    ],
    tests: [UPGRADES],
    proof: 'a backup replaced by another is refused with the service still running',
  },
  {
    id: 'restore-not-repeated',
    rule: 'A database returned to its backup is never written from the backup again.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        "  if (record.step === 'restoring') {\n    if (record.backup.holds !== null) {",
        '  if (Date.now() > 0) {\n    if (record.backup.holds !== null) {',
      ),
    ],
    tests: [UPGRADES],
    proof: 'does not restore the database again after a return that missed its deadline',
  },
  {
    id: 'restore-not-repeated-after-kill',
    rule: 'Whatever state a kill leaves a return in, a rerun writes the database at most once more, and never once it is back.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        "  if (record.step === 'restoring') {\n    if (record.backup.holds !== null) {",
        '  if (Date.now() > 0) {\n    if (record.backup.holds !== null) {',
      ),
    ],
    tests: [UPGRADES],
    proof: 'a return to the old version is finished by running restore or upgrade again',
  },
  {
    id: 'restore-puts-aside',
    rule: 'A restore copies the database\'s files aside, as they are, before it replaces them, and says what only they hold.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '  copyDatabaseFiles(copy.of, copy.path);',
        '  if (Date.now() < 0) copyDatabaseFiles(copy.of, copy.path);',
      ),
    ],
    tests: [UPGRADES],
    proof: 'copies the database\'s files as they are before a restore replaces them',
  },
  {
    id: 'copy-is-the-first-touch',
    rule: 'The copy is the first thing that touches a stopped database: nothing opens it, in any mode, between the stop and the copy.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    const copy = putAside(record);',
        '    assertNoLiveWriter(dbPath, dbPath);\n    const copy = putAside(record);',
      ),
    ],
    tests: [UPGRADES],
    proof: 'copies the database\'s files as they are before a restore replaces them',
  },
  {
    id: 'copy-is-the-first-touch-after-kill',
    rule: 'Wherever a kill leaves a return, the run that finishes it opens the database neither before its copy nor between the copy and the write.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    copy.notInReplacement = onlyInCopy(copy, source.path);',
        '    copy.notInReplacement = onlyInCopy(copy, source.path);\n    readDatabaseState(dbPath, { check: false });',
      ),
    ],
    tests: [UPGRADES],
    proof: 'a fresh copy before every overwrite, and none once the database is back',
  },
  {
    id: 'empty-file-keeps-its-log',
    rule: 'An emptied database file is copied with its full log, and the copy is not opened, since SQLite deletes the log of an empty file it opens.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '  return existsSync(file) && statSync(file).size > 0 ? file : null;',
        '  return existsSync(file) ? file : null;',
      ),
    ],
    tests: [UPGRADES],
    proof: 'copies an emptied database file with its full log',
  },
  {
    id: 'restore-looks-again-before-writing',
    rule: 'A return does not write over a database whose file or log was written after they were copied.',
    where: RESTORE_RULE,
    violation: [
      text(UPGRADE, '    if (writeMarks(dbPath) !== asCopied) {', '    if (writeMarks(dbPath) !== asCopied && Date.now() < 0) {'),
    ],
    tests: [UPGRADES],
    proof: 'does not write over a database that was written right after it was copied',
  },
  {
    id: 'restore-looks-after-the-backup-check',
    rule: 'The look for a writer is the last thing before the write: the backup is checked before it.',
    where: RESTORE_RULE,
    violation: [
      text(BACKUP, '  beforeWrite?.();\n  try {\n    await write();', '  try {\n    await write();'),
      text(BACKUP, '  const expected = readDatabaseState(backupPath, { check: true });', '  beforeWrite?.();\n  const expected = readDatabaseState(backupPath, { check: true });'),
    ],
    tests: [BACKUPS],
    proof: 'looks once more, after the backup is checked, before it writes',
  },
  {
    id: 'in-use-refuses',
    rule: 'Every SQLite error that means another connection has the database open refuses: SQLITE_BUSY and SQLITE_LOCKED with their extended codes, and SQLITE_PROTOCOL.',
    where: RESTORE_RULE,
    violation: [
      text(BACKUP, '  return /^SQLITE_(BUSY|LOCKED|PROTOCOL)/.test(', '  return /^SQLITE_(BUSY|LOCKED)$/.test('),
    ],
    tests: [BACKUPS],
    proof: 'SQLITE_BUSY_RECOVERY means another connection has the database open',
  },
  {
    id: 'no-printed-overwrite',
    rule: 'No result of upgrade or restore prints a command line that writes a database, a plist or launchd by hand.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        "  if (record.step !== 'restored') return fromCopy;",
        "  if (record.step !== 'restored') return `sqlite3 '${copy.of}' \".restore '${copy.path}'\"`;",
      ),
    ],
    tests: [UPGRADES],
    proof: 'prints no command line that writes a database',
  },
  {
    id: 'printed-line-stops-at-a-refusal',
    rule: 'The line printed after a return runs nothing more when its upgrade is refused.',
    where: RESTORE_RULE,
    violation: [text(UPGRADE, '    ` && ${fromCopy}`', '    `; ${fromCopy}`')],
    tests: [UPGRADES],
    proof: 'prints no command line that writes a database',
  },
  {
    id: 'bring-back-copies-first',
    rule: 'Bringing a copy back goes through the one write path: what the database holds is copied aside first.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        "      const restored = await replaceDatabase(\n        record,\n        { path: source!, holds, name: 'the copy brought back' },\n        did,\n        () => {\n          replaced = true;\n        },\n      );",
        '      const restored = await restoreDatabase(source!, dbPath, holds);\n      replaced = true;',
      ),
    ],
    tests: [UPGRADES],
    proof: 'goes through the one write path',
  },
  {
    id: 'restore-needs-copy',
    rule: 'A restore that cannot copy the database\'s files aside does not replace them.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '  copyDatabaseFiles(copy.of, copy.path);',
        '  try {\n    copyDatabaseFiles(copy.of, copy.path);\n  } catch {\n    // carry on\n  }',
      ),
    ],
    tests: [UPGRADES],
    proof: 'does not replace the database when its files cannot be copied aside',
  },
  {
    id: 'restore-copy-per-overwrite',
    rule: 'Every write of the backup over the database has its own copy of what it replaces, taken immediately before: a copy is never reused.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    const copy = putAside(record);',
        '    const copy = record.putAside?.at(-1) ?? putAside(record);',
      ),
    ],
    tests: [UPGRADES],
    proof: 'a killed return, run again after a service was started by hand and captured',
  },
  {
    id: 'restore-asks-after-the-writer',
    rule: 'A return does not write over a database whose writer row names a running process, on any run.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    assertNoLiveWriter(file, copy.of);',
        '    if (Date.now() < 0) assertNoLiveWriter(file, copy.of);',
      ),
    ],
    tests: [UPGRADES],
    proof: 'does not write over a database that another process is writing',
  },
  {
    id: 'restore-checks-before-stopping',
    rule: 'A restore checks that the backup and the previous release are there before it stops anything.',
    where: RESTORE_RULE,
    violation: [atStart(UPGRADE, 'whyNotBack', `${ALWAYS} return null;`)],
    tests: [UPGRADES],
    proof: 'a previous release that is gone is refused with the service still running',
  },
  {
    id: 'upgrade-checks-the-way-back',
    rule: 'An upgrade is refused before it starts when the installed release could not be returned to.',
    where: RESTORE_RULE,
    violation: [atStart(UPGRADE, 'programObstacle', `${ALWAYS} return null;`)],
    tests: [UPGRADES],
    proof: 'an upgrade is refused, before it starts, when the installed release could not be returned to',
  },
  {
    id: 'room-for-the-way-back',
    rule: 'An upgrade is refused, with the service running, without room for the backup, the copy a return keeps and the write of the restore.',
    where: RESTORE_RULE,
    violation: [text(UPGRADE, '      { folder, bytes: 2 * size },', '      { folder, bytes: 0 },')],
    tests: [UPGRADES],
    proof: 'without room for the backup and for the way back',
  },
  {
    id: 'upgrade-goes-forward',
    rule: 'When a return cannot be finished, upgrade goes forward: one command always ends with a daemon running.',
    where: RESTORE_RULE,
    violation: [text(UPGRADE, '        noWayBack = errorMessage(err);', '        throw err;')],
    tests: [UPGRADES],
    proof: 'a return that cannot be finished is left by upgrade, which goes forward',
  },
  {
    id: 'catching-up-is-started',
    rule: 'A daemon with the exact identity that has served for thirty seconds and is still catching up counts as started.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        LAUNCHD,
        "        if (Date.now() - catchingUp.since >= CATCHING_UP_HOLD_MS) return 'catching_up';",
        '',
      ),
    ],
    tests: [UPGRADES],
    proof: 'accepts a new version that has served for thirty seconds, still catching up',
  },
  {
    id: 'catching-up-must-hold',
    rule: 'A daemon that is catching up is not taken at its first answer: a provider that begins later and fails is seen, and the upgrade undone.',
    where: AGENTS_FAILBACK,
    violation: [text(LAUNCHD, 'const CATCHING_UP_HOLD_MS = 30_000;', 'const CATCHING_UP_HOLD_MS = 0;')],
    tests: [UPGRADES],
    proof: 'does not accept a new version catching up before it has served for thirty seconds',
  },
  {
    id: 'catching-up-held-by-one-process',
    rule: 'The thirty seconds are counted for one process: a daemon that is started again begins anew.',
    where: AGENTS_FAILBACK,
    violation: [
      text(
        LAUNCHD,
        '        if (catchingUp?.pid !== process.pid) catchingUp = { pid: process.pid, since: Date.now() };',
        '        catchingUp ??= { pid: process.pid, since: Date.now() };',
      ),
    ],
    tests: [UPGRADES],
    proof: 'counts the thirty seconds for one process',
  },
  {
    id: 'catching-up-is-started-on-return',
    rule: 'The previous version catching up after a return counts as started, so the return is finished.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        LAUNCHD,
        "        if (Date.now() - catchingUp.since >= CATCHING_UP_HOLD_MS) return 'catching_up';",
        '',
      ),
    ],
    tests: [UPGRADES],
    proof: 'accepts the previous version catching up on a return',
  },
  {
    id: 'unhealthy-is-not-started',
    rule: 'A daemon that reports itself unhealthy has not started, whatever its identity.',
    where: AGENTS_FAILBACK,
    violation: [
      text(
        LAUNCHD,
        "        accepted && body.status === 'healthy',",
        "        accepted && body.status !== 'starting',",
      ),
    ],
    tests: [UPGRADES],
    proof: 'undoes an upgrade whose new version reports itself unhealthy',
  },
  {
    id: 'unhealthy-component-is-not-started',
    rule: 'A daemon that is catching up while one of its components reports unhealthy has not started: the upgrade is undone.',
    where: AGENTS_FAILBACK,
    violation: [
      text(
        LAUNCHD,
        '      const accepted = exact && launchdAccepted && unhealthy.length === 0;',
        '      const accepted = exact && launchdAccepted && unhealthy.length >= 0;',
      ),
    ],
    tests: [UPGRADES],
    proof: 'undoes an upgrade whose new version is catching up while its capture reports unhealthy',
  },
  {
    id: 'restore-copy-is-what-is-replaced',
    rule: 'Wherever a kill leaves a return, the copy recorded before each write over the database is, byte for byte, the files that write replaces.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '  copyDatabaseFiles(copy.of, copy.path);',
        '  copyDatabaseFiles(record.backup.path, copy.path);',
      ),
    ],
    tests: [UPGRADES],
    proof: 'a fresh copy before every overwrite, and none once the database is back',
  },
  {
    id: 'restore-copy-fresh-after-kill',
    rule: 'Wherever a kill leaves a return, a run that writes over the database again takes a new copy first.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    const copy = putAside(record);',
        '    const copy = record.putAside?.at(-1) ?? putAside(record);',
      ),
    ],
    tests: [UPGRADES],
    proof: 'a fresh copy before every overwrite, and none once the database is back',
  },
  {
    id: 'copy-is-raw',
    rule: 'The copy kept of a database is of its files as they are, the log and its index included, and is never written into a folder that exists.',
    where: RESTORE_RULE,
    violation: [text(BACKUP, "    for (const suffix of ['', '-wal', '-shm']) {\n      if (!existsSync(`${dbPath}${suffix}`)) continue;", "    for (const suffix of ['']) {\n      if (!existsSync(`${dbPath}${suffix}`)) continue;")],
    tests: [BACKUPS],
    proof: 'copies a database\'s files as they are, damaged or not, into a folder that is new',
  },
  {
    id: 'symlinked-database-copied-with-its-log',
    rule: 'A database whose path is a symlink is copied from where the file itself is, with the log SQLite keeps beside it.',
    where: RESTORE_RULE,
    violation: [
      text(
        BACKUP,
        'export function copyDatabaseFiles(path: string, folder: string): void {\n  const dbPath = realDatabasePath(path);',
        'export function copyDatabaseFiles(path: string, folder: string): void {\n  const dbPath = path;',
      ),
    ],
    tests: [BACKUPS],
    proof: 'copies the log from beside the file a symlink leads to',
  },
  {
    id: 'symlinked-database-returned',
    rule: 'A return of a database whose path is a symlink names, copies and counts the file itself.',
    where: RESTORE_RULE,
    violation: [
      text(UPGRADE, '    of: realDatabasePath(record.databasePath),', '    of: record.databasePath,'),
    ],
    tests: [UPGRADES],
    proof: 'copies a database whose path is a symlink with the log that is beside the file itself',
  },
  {
    id: 'damaged-database-returned',
    rule: 'A live database SQLite cannot read is copied aside as it is and returned to its backup.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    if (err instanceof LiveWriterError || isInUse(err)) throw err;',
        '    if (err instanceof LiveWriterError || isInUse(err) || Date.now() > 0) throw err;',
      ),
    ],
    tests: [UPGRADES],
    proof: 'is copied aside as it is and returned to its backup',
  },
  {
    id: 'damaged-file-restored-into',
    rule: 'A backup is restored into a file SQLite no longer takes for a database, in place.',
    where: RESTORE_RULE,
    violation: [
      text(BACKUP, '    if (!isDamage(err)) throw err;', '    if (!isDamage(err) || Date.now() > 0) throw err;'),
    ],
    tests: [BACKUPS],
    proof: 'restores a backup into a file SQLite no longer takes for a database',
  },
  {
    id: 'unwritable-header-restored-into',
    rule: 'A backup is restored into a file whose header SQLite reads and will not write, in place.',
    where: RESTORE_RULE,
    violation: [
      text(BACKUP, '  return /^SQLITE_(CORRUPT|NOTADB|IOERR_SHORT_READ|READONLY)/.test(', '  return /^SQLITE_(CORRUPT|NOTADB|IOERR_SHORT_READ)/.test('),
    ],
    tests: [BACKUPS],
    proof: 'whose header names a write version SQLite refuses to write',
  },
  {
    id: 'upgrade-not-onto-damage',
    rule: 'An upgrade does not go forward from a failed return onto a database that does not pass SQLite\'s check.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    ({ schemaVersion } = readDatabaseState(record.databasePath, { check: true }));',
        '    ({ schemaVersion } = readDatabaseState(record.databasePath, { check: false }));',
      ),
    ],
    tests: [UPGRADES],
    proof: 'upgrade does not go forward onto a database with its pages damaged',
  },
  {
    id: 'install-refuses-unfinished',
    rule: 'install is refused under a label, in a home or on a database that an unfinished upgrade names.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '      label === record.label || label === record.previous.label',
        '      label === record.label',
      ),
    ],
    tests: [UPGRADES],
    proof: 'install is refused under a label, in a home or on a database that an unfinished upgrade names',
  },
  {
    id: 'copies-named-by-every-command',
    rule: 'Every copy kept and still on disk is named by every result, whatever its outcome, and carried into the next upgrade\'s record.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    ...(outstanding(record).length > 0\n',
        "    ...(outstanding(record).length > 0 && outcome === 'restored'\n",
      ),
    ],
    tests: [UPGRADES],
    proof: 'names every copy it keeps, whatever the command and its outcome',
  },
  {
    id: 'previous-release-checked-as-it-starts',
    rule: 'Before anything is stopped, the release a return goes back to is checked as it checks itself at a start.',
    where: RESTORE_RULE,
    violation: [
      text(
        UPGRADE,
        '    return `the release at ${cli} would refuse to start: ${errorMessage(err)}`;',
        '    return errorMessage(err).length > 0 ? null : null;',
      ),
    ],
    tests: ['tests/runtime/promotion-receipt.test.ts'],
    proof: 'names what a stray file in the prefix would make the release refuse',
  },
  {
    id: 'replace-needs-an-agent',
    rule: 'install --replace is refused when the label has no installed agent to take a port, home and database from.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        LAUNCHD,
        '  if (!existsSync(plistPath) && options.replace === true) {',
        '  if (!existsSync(plistPath) && options.replace === true && Date.now() < 0) {',
      ),
    ],
    tests: [INSTALLS],
    proof: 'refuses to replace an agent that is not installed',
  },
  {
    id: 'replace-keeps-database',
    rule: 'install --replace keeps the installed agent\'s port, home and database unless an option says otherwise.',
    where: OWNER_UPGRADE,
    violation: [atStart(UPGRADE, 'replacementEnvironment', `${ALWAYS} return { ...$1 };`)],
    tests: [INSTALLS],
    proof: 'keeps the installed agent\'s port, home, database and capture when given only digests',
  },
  {
    id: 'replace-refuses-other-database',
    rule: 'install --replace starts an agent on another database only when told to in so many words.',
    where: OWNER_UPGRADE,
    violation: [
      text(UPGRADE, '  if (!switchDatabase && (after.home', '  if (!switchDatabase && Date.now() < 0 && (after.home'),
    ],
    tests: [INSTALLS],
    proof: 'refuses another home unless told to switch databases',
  },
  {
    id: 'upgrade-names-agents',
    rule: 'An upgrade that finds no agent under its label names the agents there are, not install.',
    where: OWNER_UPGRADE,
    violation: [atStart(UPGRADE, 'installedAgents', `${ALWAYS} return [];`)],
    tests: [UPGRADES],
    proof: 'names the agents it finds and --from-label',
  },
  {
    id: 'upgrade-sees-other-release',
    rule: 'An upgrade does not answer "unchanged" when another release was installed over the one it recorded.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        UPGRADE,
        'sameArtifact && installedReceipt(label) === artifact.verifiedPromotionReceiptDigest',
        'sameArtifact && installedReceipt(label) !== undefined',
      ),
    ],
    tests: [UPGRADES],
    proof: 'upgrades again when another release was installed over the one it recorded',
  },
  {
    id: 'refused-backup-leaves-nothing',
    rule: 'A backup that is refused leaves no partial copy, and the earlier backup as it was.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        BACKUP,
        "    for (const suffix of ['', '-wal', '-shm']) rmSync(`${partial}${suffix}`, { force: true });\n    throw err;",
        '    throw err;',
      ),
    ],
    tests: [BACKUPS],
    proof: 'refuses a damaged database, keeps the earlier backup and leaves no partial copy',
  },
  {
    id: 'operation-lock-reused-pid',
    rule: 'An unrelated process with a dead owner\'s process id does not hold the operation lock.',
    where: OWNER_UPGRADE,
    violation: [atStart(OPERATION_LOCK, 'sameLiveProcess', `${ALWAYS} return isProcessAlive($0);`)],
    tests: ['tests/runtime/pid-lock.test.ts'],
    proof: 'takes over a lock whose process id now belongs to another, later process',
  },
  {
    id: 'restore-keeps-file',
    rule: 'A restore writes into the database file that is there, which earlier releases are bound to by inode.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        BACKUP,
        '      await source.backup(dbPath);',
        "      rmSync(dbPath);\n      for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });\n      copyFileSync(backupPath, dbPath);",
      ),
    ],
    tests: [BACKUPS],
    proof: 'restores into the file that is there',
  },
  {
    id: 'upgrade-failure-restores',
    rule: 'An upgrade whose new version fails ends with the old version on the database as it was backed up.',
    where: AGENTS_FAILBACK,
    violation: [atStart(BACKUP, 'restoreDatabase', `${ALWAYS} return $2;`)],
    tests: [UPGRADES],
    proof: 'puts the old version back when the new one is not healthy by the deadline',
  },
  {
    id: 'upgrade-killed-settles',
    rule: 'An upgrade killed at any step is finished by running it again: one daemon, a database it opens, the backup intact.',
    where: OWNER_UPGRADE,
    // Every step taken again from the start, the backup included.
    violation: [atStart(UPGRADE, 'reached', `${ALWAYS} return false;`)],
    tests: [UPGRADES],
    proof: 'an upgrade in place is finished by running it again',
  },
  {
    id: 'restore-killed-settles',
    rule: 'A return to the old version that is killed is finished as a return, never as the upgrade.',
    where: OWNER_UPGRADE,
    violation: [text(UPGRADE, "  if (!goingBack(record)) writeRecord(record, 'restoring');\n", '')],
    tests: [UPGRADES],
    proof: 'a return to the old version is finished by running restore or upgrade again',
  },
  {
    id: 'upgrade-other-artifact-refused',
    rule: 'An upgrade that is part-way is not continued with another artifact.',
    where: OWNER_UPGRADE,
    violation: [text(UPGRADE, '      if (!sameArtifact) {', '      if (!sameArtifact && Date.now() < 0) {')],
    tests: [UPGRADES],
    proof: 'refuses another artifact while an upgrade is part-way',
  },
  {
    id: 'upgrade-repeat-keeps-backup',
    rule: 'An upgrade run again after it succeeded changes nothing, so the backup that leads back is kept.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        UPGRADE,
        "if (record?.step === 'done' && sameArtifact && installedReceipt(label) === artifact.verifiedPromotionReceiptDigest) {",
        "if (record?.step === 'done' && sameArtifact && installedReceipt(label) === artifact.verifiedPromotionReceiptDigest && Date.now() < 0) {",
      ),
    ],
    tests: [UPGRADES],
    proof: 'changes nothing when run again after it succeeded',
  },
  {
    id: 'backup-names-no-writer',
    rule: 'A backup does not name the upgrading process as the database\'s writer, which the old version would refuse.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        UPGRADE,
        '      acquireDatabaseAuthority(record.databasePath)?.release();\n      record.backup.holds',
        '      acquireDatabaseAuthority(record.databasePath);\n      record.backup.holds',
      ),
    ],
    tests: [UPGRADES],
    proof: 'upgrades in place behind a verified backup',
  },
  {
    id: 'install-backs-up-before-migrating',
    rule: 'Install backs an older database up before it migrates it.',
    where: OWNER_UPGRADE,
    violation: [
      text(
        LAUNCHD,
        '  if (schemaVersion === latest) return;\n',
        '  if (schemaVersion === latest) return;\n  if (Date.now() > 0) {\n    new SqliteStorage(config.dbPath).close();\n    return;\n  }\n',
      ),
    ],
    tests: [UPGRADES],
    proof: 'install creates a missing database, and backs an older one up before migrating it',
  },
  {
    id: 'dependencies-pinned',
    rule: 'The dependency versions installed from the tarball are the ones the shrinkwrap pins.',
    where: 'Owner decision 6: "Preserve exact-artifact verification"',
    violation: [atStart('tools/pinned-dependencies.mjs', 'differencesFromShrinkwrap', `${ALWAYS} return [];`)],
    tests: ['tests/governance/pinned-dependencies.test.ts'],
    proof: 'names a package installed at another version than the one pinned',
  },
  {
    id: 'bundle-content-pinned',
    rule: 'A build refuses a bundled dependency whose files are not, byte for byte, the pinned ones.',
    where: OWNER_ARTIFACT,
    violation: [atStart(PINNED, 'assertBundleIsPinned', `${ALWAYS} return;`)],
    tests: ['tests/governance/pinned-dependencies.test.ts'],
    proof: 'refuses to build with a changed file in a dependency',
  },
  {
    id: 'start-verifies-installed-tree',
    rule: 'Every start verifies the installed tree, so a changed bundled file keeps the daemon from starting.',
    where: OWNER_ARTIFACT,
    violation: [text(RUNTIME, '  if (exactLaunch) {\n', '  if (exactLaunch && Date.now() < 0) {\n')],
    tests: ['tests/runtime/database-identity.test.ts'],
    proof: 'refuses to start when a file of the installed tree has changed',
  },
  {
    id: 'changed-bundled-file-refused',
    rule: 'The check a start makes refuses a changed file of a bundled dependency, and needs no tarball.',
    where: OWNER_ARTIFACT,
    violation: [
      text(
        RECEIPT,
        '  const installedTree = digestPromotionInstalledTree(located.prefix);\n  if (',
        '  const installedTree = digestPromotionInstalledTree(located.prefix);\n  if (input.tarball !== false) if (',
      ),
    ],
    tests: ['tests/runtime/promotion-receipt.test.ts'],
    proof: 'rejects a changed file of a bundled dependency',
  },
  {
    id: 'dependencies-bundled',
    rule: 'The tarball holds its dependencies, so an install resolves none.',
    where: 'Owner decision 6: "Preserve exact-artifact verification"',
    violation: [text('package.json', '  "bundleDependencies": true,\n', '')],
    tests: ['tests/governance/pinned-dependencies.test.ts'],
    proof: 'bundles every dependency',
  },
  // At every step: each violation leaves the command's end state as it is and
  // only moves the disabling of one agent to after the enabling of the other.
  {
    id: 'service-restarts',
    rule: 'An installed service starts at login and again after a crash.',
    where: OWNER_UPGRADE,
    violation: [text(LAUNCHD, '    <key>RunAtLoad</key>\n    <true/>\n', '')],
    tests: [INSTALLS],
    proof: 'starts an installed agent again at login and after a crash',
  },

  // Install and upgrade: failing back.
  {
    id: 'health-exact-identity',
    rule: 'A service is accepted as healthy only when it is the one that was installed.',
    where: AGENTS_FAILBACK,
    violation: [
      text(
        LAUNCHD,
        'const exact = Object.entries(expected).every(([key, value]) => details?.[key] === value);',
        'const exact = Object.keys(expected).length >= 0;',
      ),
    ],
    tests: [INSTALLS],
    proof: 'refuses to install a healthy service whose instance_nonce',
  },
  {
    id: 'port-released',
    rule: 'A service is started only once the one before it has let go of the port.',
    where: AGENTS_FAILBACK,
    violation: [atStart(LAUNCHD, 'waitForStoppedEndpoint', `${ALWAYS} return;`)],
    tests: [UPGRADES],
    proof: 'starts the new version only once the old one has let go of the port',
  },
  {
    id: 'replace-restores-plist',
    rule: 'A replacement install that fails puts the old plist back.',
    where: AGENTS_FAILBACK,
    violation: [
      text(
        LAUNCHD,
        '        if (previousPlist !== null) {\n          atomicWrite({ filePath: plistPath, content: previousPlist, secretSensitive: true });',
        '        if (previousPlist !== null) {',
      ),
    ],
    tests: [INSTALLS],
    proof: 'puts the old plist back and restarts it',
  },
];

function occurrences(source, find) {
  if (find instanceof RegExp) {
    return [...source.matchAll(new RegExp(find.source, 'g'))].length;
  }
  return source.split(find).length - 1;
}

/** The body of a top-level function, or of a method of a top-level class. */
function findBody(file, source, target) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const [first, method] = target.split('.');
  for (const statement of tree.statements) {
    if (method === undefined) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === first && statement.body) {
        return statement;
      }
    } else if (ts.isClassDeclaration(statement) && statement.name?.text === first) {
      for (const member of statement.members) {
        if (ts.isMethodDeclaration(member) && member.name.getText(tree) === method && member.body) {
          return member;
        }
      }
    }
  }
  return undefined;
}

/** The source with one change applied, or undefined when what it names is gone. */
function applyChange(change, source) {
  if (change.target === undefined) {
    if (occurrences(source, change.find) !== 1) return undefined;
    return source.replace(change.find, () => change.replace);
  }
  const declaration = findBody(change.file, source, change.target);
  if (declaration === undefined) return undefined;
  let code = change.code;
  for (const [index, parameter] of declaration.parameters.entries()) {
    if (!code.includes(`$${index}`)) continue;
    if (!ts.isIdentifier(parameter.name)) return undefined;
    code = code.replaceAll(`$${index}`, parameter.name.text);
  }
  if (/\$\d/.test(code)) return undefined;
  const at = declaration.body.getStart() + 1;
  return `${source.slice(0, at)}\n${code}\n${source.slice(at)}`;
}

const describeChange = (change) =>
  change.target === undefined ? change.file : `${change.target} in ${change.file}`;

function copyTree(destination) {
  const listed = spawnSync(
    'git',
    ['ls-files', '-co', '--exclude-standard', '-z'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0) throw new Error(listed.stderr);
  for (const file of listed.stdout.split('\0')) {
    if (file.length === 0 || file === 'node_modules' || !existsSync(join(ROOT, file))) continue;
    mkdirSync(dirname(join(destination, file)), { recursive: true });
    cpSync(join(ROOT, file), join(destination, file));
  }
  symlinkSync(join(ROOT, 'node_modules'), join(destination, 'node_modules'));
}

/** The first type error of the copy, or undefined. A violation that does not
 * compile would fail its test for a reason that proves nothing. */
function typeError(copy) {
  const checked = spawnSync(
    process.execPath,
    [
      join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'),
      '--noEmit',
      '--incremental',
      '--tsBuildInfoFile',
      join(copy, '.verify-guarantees.tsbuildinfo'),
    ],
    { cwd: copy, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return checked.status === 0 ? undefined : (checked.stdout || checked.stderr).trim().split('\n')[0];
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function runTests(copy, tests, proof) {
  const report = join(copy, '.verify-guarantees-report.json');
  rmSync(report, { force: true });
  const run = spawnSync(
    process.execPath,
    [
      join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'),
      'run',
      '--config',
      'vitest.ci.config.ts',
      ...tests,
      ...(proof === undefined ? [] : ['-t', escapeRegExp(proof)]),
      '--reporter=json',
      `--outputFile=${report}`,
    ],
    { cwd: copy, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(report, 'utf8'));
  } catch {
    return { ran: 0, failed: [], broken: (run.stderr || run.stdout).trim().slice(-600) };
  }
  const failed = [];
  const why = new Map();
  let broken;
  let ran = 0;
  for (const file of parsed.testResults) {
    const name = file.name.slice(copy.length + 1);
    ran += file.assertionResults.filter((test) => test.status !== 'pending' && test.status !== 'skipped').length;
    const failures = file.assertionResults.filter((test) => test.status === 'failed');
    for (const test of failures) {
      failed.push(`${name} > ${test.title}`);
      why.set(failed.at(-1), (test.failureMessages?.[0] ?? '').split('\n')[0]);
    }
    if (failures.length === 0 && file.status === 'failed') {
      broken = `${name} did not load: ${(file.message ?? '').slice(0, 300)}`;
    }
  }
  if (ran === 0 && broken === undefined) broken = 'no test ran';
  return { ran, failed, why, broken };
}

/** How Vitest and `waitFor` report a test that ran out of time. */
const TIMED_OUT = /STACK_TRACE_ERROR|timed out|waitFor: timeout/i;

function judge(copy, entry, options) {
  const originals = new Map();
  const restore = () => {
    for (const [path, source] of originals) writeFileSync(path, source);
  };
  for (const change of entry.violation) {
    const path = join(copy, change.file);
    if (!originals.has(path)) originals.set(path, readFileSync(path, 'utf8'));
    const changed = applyChange(change, readFileSync(path, 'utf8'));
    if (changed === undefined) {
      restore();
      return { verdict: 'ANCHOR LOST', detail: `${describeChange(change)} is no longer there`, failed: [] };
    }
    writeFileSync(path, changed);
  }
  try {
    const error = typeError(copy);
    if (error !== undefined) return { verdict: 'DOES NOT COMPILE', detail: error, failed: [] };
    const proof = options.testsOverride === undefined && !options.wholeFiles ? entry.proof : undefined;
    const result = runTests(copy, options.testsOverride ?? entry.tests, proof);
    if (result.broken !== undefined) return { verdict: 'BROKEN', detail: result.broken, failed: result.failed };
    if (result.failed.length === 0) {
      return { verdict: 'NOT CAUGHT', detail: `${result.ran} tests passed with the violation in place`, failed: [] };
    }
    const named =
      options.testsOverride !== undefined
        ? result.failed[0]
        : result.failed.find((name) => name.includes(entry.proof));
    if (named === undefined) {
      return {
        verdict: 'WRONG TEST',
        detail: `"${entry.proof}" passed; failed instead: ${result.failed[0]}`,
        failed: result.failed,
      };
    }
    const reason = result.why.get(named);
    if (TIMED_OUT.test(reason) && entry.byTimeout !== true) {
      return {
        verdict: 'TIMED OUT',
        detail: `${named}: ${reason}; a slow machine does the same. If the violation is a wait that never ends, say byTimeout`,
        failed: result.failed,
      };
    }
    const others = result.failed.length - 1;
    return {
      verdict: 'caught',
      detail: `${named}${others > 0 ? ` (+${others} more)` : ''}: ${reason}`,
      failed: result.failed,
    };
  } finally {
    restore();
  }
}

function main() {
  const args = process.argv.slice(2);
  const onlyAt = args.indexOf('--only');
  const only = onlyAt >= 0 ? new RegExp(args[onlyAt + 1]) : undefined;
  const testsAt = args.indexOf('--tests');
  const testsOverride =
    testsAt >= 0
      ? args.slice(testsAt + 1).filter((arg) => !arg.startsWith('--'))
      : undefined;
  const options = { testsOverride, wholeFiles: args.includes('--whole-files') };
  const selected = GUARANTEES.filter((entry) => only === undefined || only.test(entry.id));
  if (args.includes('--list')) {
    for (const entry of selected) {
      process.stdout.write(
        `${entry.id}\n  ${entry.rule}\n  ${entry.where}\n  ${entry.violation.map(describeChange).join(', ')}\n` +
          `  ${entry.tests.join(', ')} > ${entry.proof}\n`,
      );
    }
    return;
  }
  if (selected.length === 0) throw new Error('no guarantee selected');

  const started = Date.now();
  const copy = realpathSync(mkdtempSync(join(tmpdir(), 'echo-context-guarantees-')));
  const rows = [];
  try {
    copyTree(copy);
    const error = typeError(copy);
    if (error !== undefined) {
      process.stdout.write(`The tree does not compile before any violation is applied:\n${error}\n`);
      process.exitCode = 2;
      return;
    }
    const allTests = testsOverride ?? [...new Set(selected.flatMap((entry) => entry.tests))];
    const baseline = runTests(copy, allTests);
    if (baseline.broken !== undefined || baseline.failed.length > 0) {
      process.stdout.write(
        `The tests fail before any violation is applied, so nothing can be judged:\n` +
          `${[...baseline.failed, baseline.broken ?? ''].join('\n')}\n`,
      );
      process.exitCode = 2;
      return;
    }
    process.stdout.write(`baseline: ${baseline.ran} tests pass unmodified\n`);

    for (const entry of selected) {
      const row = { entry, ...judge(copy, entry, options) };
      rows.push(row);
      process.stdout.write(`${row.verdict.padEnd(16)} ${entry.id}\n`);
      if (args.includes('--verbose')) {
        for (const name of row.failed) process.stdout.write(`                 ${name}\n`);
      }
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }

  process.stdout.write('\n| Guarantee | Violation in | Result | Failing test or reason |\n|---|---|---|---|\n');
  for (const { entry, verdict, detail } of rows) {
    process.stdout.write(
      `| ${entry.rule} | ${entry.violation.map(describeChange).join('; ')} | ${verdict} | ${detail} |\n`,
    );
  }
  const lost = rows.filter((row) => row.verdict !== 'caught');
  process.stdout.write(
    `\n${rows.length - lost.length} of ${rows.length} violations caught in ` +
      `${Math.round((Date.now() - started) / 1000)} s\n`,
  );
  if (lost.length > 0) process.exitCode = 1;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
