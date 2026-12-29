#!/usr/bin/env node
// Proves that each guarantee below is held by a test: applies one deliberate
// violation at a time to a scratch copy of the tree and runs the tests named
// for it. A violation that passes its tests fails the run.
//
//   node tools/verify-guarantees.mjs                  every guarantee
//   node tools/verify-guarantees.mjs --only <regex>   guarantees whose id matches
//   node tools/verify-guarantees.mjs --tests <path>…  run these tests instead of
//                                                     the named ones (to ask
//                                                     "does anything catch it?")
//   node tools/verify-guarantees.mjs --verbose        name every failing test
//   node tools/verify-guarantees.mjs --list           print the table and exit
//
// To add a guarantee, add one entry. `find` must occur exactly once in `file`;
// when the code moves, the run reports the entry as ANCHOR LOST and fails, so a
// guarantee cannot silently drop out of the table.

import { spawnSync } from 'node:child_process';
import {
  cpSync,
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

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SHARED = 'src/capture/extractors/_shared.ts';
const LOGS = 'tests/guarantees/no-content-in-logs.test.ts';
const LAUNCHD = 'src/runtime/launchd.ts';

const AGENTS_LOOPBACK = 'AGENTS.md: "The runtime binds loopback only"';
const AGENTS_LOGS = 'AGENTS.md: "Never put product credentials in this package, its plist, logs, or evidence"';
const AGENTS_CONFIG = 'AGENTS.md: "reads only `ECHO_CONTEXT_*` configuration"';
const AGENTS_COPY = 'AGENTS.md: "Copy legacy SQLite state read-only … preserve the old database"';
const AGENTS_MEMORY = 'AGENTS.md: "Keep query/startup memory bounded regardless of database or source-history size"';
const AGENTS_CHECKPOINT = 'AGENTS.md: "New capture adapters need durable checkpoints and capped/coalesced work"';
const OWNER_REPLAY = 'Owner decision 4: "Genuinely new or changed content stays discoverable"';
const AGENTS_FAILBACK = 'AGENTS.md: "fail back automatically before claiming health"';

export const GUARANTEES = [
  {
    id: 'loopback-config',
    rule: 'Configuration refuses a host that is not loopback.',
    where: AGENTS_LOOPBACK,
    file: 'src/runtime/config.ts',
    find: "if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {",
    replace: 'if (host.length === 0) {',
    tests: ['tests/runtime/config.test.ts'],
  },
  {
    id: 'loopback-server-default',
    rule: 'A server started without a host listens on loopback.',
    where: AGENTS_LOOPBACK,
    file: 'src/mcp/server.ts',
    find: "options.host ?? '127.0.0.1'",
    replace: "options.host ?? '0.0.0.0'",
    tests: ['tests/mcp/server.test.ts'],
  },
  {
    id: 'logs-claude-malformed-line',
    rule: 'A malformed Claude Code session line never reaches the log.',
    where: AGENTS_LOGS,
    file: 'src/capture/extractors/claude-code.ts',
    find: 'classification: "malformed_json",',
    replace: 'classification: "malformed_json", line,',
    tests: [LOGS],
  },
  {
    id: 'logs-codex-malformed-line',
    rule: 'A malformed Codex session line never reaches the log.',
    where: AGENTS_LOGS,
    file: 'src/capture/extractors/codex.ts',
    find: '    if (parsed === null) {\n      // A malformed record is an opaque',
    replace:
      '    if (parsed === null) {\n      log.warn("parse_failed", { line });\n      // A malformed record is an opaque',
    tests: [LOGS],
  },
  {
    id: 'logs-codex-prompt',
    rule: 'Capturing a Codex turn never logs the prompt.',
    where: AGENTS_LOGS,
    file: 'src/capture/extractors/codex.ts',
    find: 'log.info("candidate", {',
    replace: 'log.info("candidate", { prompt: turn.user_message,',
    tests: [LOGS],
  },
  {
    id: 'logs-gate-content',
    rule: 'The capture gate never logs the content of an event.',
    where: AGENTS_LOGS,
    file: 'src/capture/gate.ts',
    find: "log.info('accepted', { source, timestamp });",
    replace:
      "log.info('accepted', { source, timestamp, content: (event as { content?: unknown }).content });",
    tests: [LOGS],
  },
  {
    id: 'logs-tool-arguments',
    rule: 'The record of recent tool calls never holds the text of an argument.',
    where: AGENTS_LOGS,
    file: 'src/mcp/request-log.ts',
    find: "query_length: stringLength(obj['query']),",
    replace: "query: stringValue(obj['query']),",
    tests: [LOGS],
  },
  {
    id: 'plist-credential',
    rule: 'The launchd plist carries no credential from the installing shell.',
    where: AGENTS_LOGS,
    file: LAUNCHD,
    find: '  if (config.identity.instanceNonce !== null) {\n    entries.push',
    replace:
      "  if (process.env['ANTHROPIC_API_KEY']) entries.push(['ANTHROPIC_API_KEY', process.env['ANTHROPIC_API_KEY']]);\n  if (config.identity.instanceNonce !== null) {\n    entries.push",
    tests: ['tests/guarantees/plist-environment.test.ts'],
  },
  {
    id: 'config-echo-home',
    rule: 'Configuration is read only from ECHO_CONTEXT_* variables.',
    where: AGENTS_CONFIG,
    file: 'src/runtime/config.ts',
    find: "env['ECHO_CONTEXT_HOME'] ??",
    replace: "env['ECHO_CONTEXT_HOME'] ?? env['ECHO_HOME'] ??",
    tests: ['tests/guarantees/configuration-surface.test.ts'],
  },
  {
    id: 'copy-source-opened-read-write',
    rule: 'Copying a legacy database leaves its files byte-identical, even after a crash left a write-ahead log.',
    where: AGENTS_COPY,
    file: 'src/migration/copy-database.ts',
    find: 'new Database(source, { readonly: true, fileMustExist: true })',
    replace: 'new Database(source, { fileMustExist: true })',
    tests: ['tests/guarantees/legacy-copy-read-only.test.ts'],
  },
  {
    id: 'copy-writes-to-source',
    rule: 'Copying a legacy database never changes its schema or rows.',
    where: AGENTS_COPY,
    file: 'src/migration/copy-database.ts',
    find: 'sourceDb = new Database(source, { readonly: true, fileMustExist: true });',
    replace:
      "sourceDb = new Database(source, { fileMustExist: true });\n    sourceDb.exec('CREATE TABLE IF NOT EXISTS touched_by_copy (x)');",
    tests: ['tests/guarantees/legacy-copy-read-only.test.ts'],
  },
  {
    id: 'memory-tail-read',
    rule: 'One read of a session file is capped.',
    where: AGENTS_MEMORY,
    file: SHARED,
    find: '      unreadLength,\n      MAX_JSONL_READ_BYTES,',
    replace: '      unreadLength,',
    tests: ['tests/capture/extractors/_shared.test.ts'],
  },
  {
    id: 'memory-file-cache',
    rule: 'The per-file cache of a capture adapter is capped however many session files exist.',
    where: AGENTS_MEMORY,
    file: SHARED,
    find: 'new BoundedLruMap<string, V>(MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES)',
    replace: 'new BoundedLruMap<string, V>(Number.MAX_SAFE_INTEGER)',
    tests: ['tests/guarantees/bounded-capture-memory.test.ts'],
  },
  {
    id: 'memory-boot-scan',
    rule: 'Startup handles each session file as it is found; it does not list the tree first.',
    where: AGENTS_MEMORY,
    file: SHARED,
    find: '    for await (const path of discoverJsonlPaths(prefix)) {\n      if ((await visit(path)) === false) break;',
    replace:
      '    const all: string[] = [];\n    for await (const path of discoverJsonlPaths(prefix)) all.push(path);\n    for (const path of all) {\n      if ((await visit(path)) === false) break;',
    tests: ['tests/guarantees/bounded-capture-memory.test.ts'],
  },
  {
    id: 'memory-payload-page',
    rule: 'Stored payloads are fetched a bounded page at a time.',
    where: AGENTS_MEMORY,
    file: 'src/storage/sqlite.ts',
    find: 'page.length >= STORAGE_PAYLOAD_PAGE_ROWS ||',
    replace: 'page.length >= Number.MAX_SAFE_INTEGER ||',
    tests: ['tests/storage/sqlite-budgets.test.ts'],
  },
  {
    id: 'memory-query-bytes',
    rule: 'One query reads a bounded number of stored bytes.',
    where: AGENTS_MEMORY,
    file: 'src/storage/budgets.ts',
    find: /export const STORAGE_QUERY_STORED_BYTES = [^;]+;/,
    replace: 'export const STORAGE_QUERY_STORED_BYTES = Number.MAX_SAFE_INTEGER;',
    tests: ['tests/storage/sqlite-budgets.test.ts'],
  },
  {
    id: 'checkpoint-codex',
    rule: 'Codex capture saves a durable checkpoint.',
    where: AGENTS_CHECKPOINT,
    file: 'src/capture/extractors/codex.ts',
    find: '    await storage.upsertCaptureCheckpoint({',
    replace: '    if (Date.now() < 0) await storage.upsertCaptureCheckpoint({',
    tests: ['tests/capture/segment-design.test.ts'],
  },
  {
    id: 'checkpoint-claude',
    rule: 'Claude Code capture saves a durable checkpoint.',
    where: AGENTS_CHECKPOINT,
    file: 'src/capture/extractors/claude-code.ts',
    find: '    await storage.upsertCaptureCheckpoint({',
    replace: '    if (Date.now() < 0) await storage.upsertCaptureCheckpoint({',
    tests: ['tests/capture/segment-design.test.ts'],
  },
  {
    id: 'rewrite-stored-codex',
    rule: 'A Codex turn rewritten in place is stored again, not dropped as a duplicate.',
    where: OWNER_REPLAY,
    file: 'src/capture/extractors/codex.ts',
    find: 'dedupeParts.push(`source-generation:${cur.source!.generation}`);',
    replace: '',
    tests: ['tests/capture/extractors/codex.test.ts'],
  },
  {
    id: 'rewrite-stored-claude',
    rule: 'A Claude Code turn rewritten in place is stored again, not dropped as a duplicate.',
    where: OWNER_REPLAY,
    file: 'src/capture/extractors/claude-code.ts',
    find: 'dedupeParts.push(`source-generation:${cur.source!.generation}`);',
    replace: '',
    tests: ['tests/capture/extractors/claude-code.test.ts'],
  },
  {
    id: 'cutover-fail-back',
    rule: 'A cutover whose new service fails restores the old one.',
    where: AGENTS_FAILBACK,
    file: LAUNCHD,
    find: "        'stop_rejected_next',\n        `${errorMessage(primary)}; candidate stop failed, so legacy state was not restored: ` +\n          errorMessage(stopErr),\n      );\n    }\n    try {\n      await ops.restoreLegacy();",
    replace:
      "        'stop_rejected_next',\n        `${errorMessage(primary)}; candidate stop failed, so legacy state was not restored: ` +\n          errorMessage(stopErr),\n      );\n    }\n    try {",
    tests: ['tests/runtime/launchd.test.ts'],
  },
];

function occurrences(text, find) {
  if (find instanceof RegExp) {
    return [...text.matchAll(new RegExp(find.source, 'g'))].length;
  }
  return text.split(find).length - 1;
}

function copyTree(destination) {
  const listed = spawnSync(
    'git',
    ['ls-files', '-co', '--exclude-standard', '-z'],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0) throw new Error(listed.stderr);
  for (const file of listed.stdout.split('\0')) {
    if (file.length === 0 || file === 'node_modules') continue;
    mkdirSync(dirname(join(destination, file)), { recursive: true });
    cpSync(join(ROOT, file), join(destination, file));
  }
  symlinkSync(join(ROOT, 'node_modules'), join(destination, 'node_modules'));
}

function runTests(copy, tests) {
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
  let broken;
  for (const file of parsed.testResults) {
    const name = file.name.slice(copy.length + 1);
    const failures = file.assertionResults.filter((test) => test.status === 'failed');
    for (const test of failures) failed.push(`${name} > ${test.title}`);
    if (failures.length === 0 && file.status === 'failed') {
      broken = `${name} did not load: ${(file.message ?? '').slice(0, 300)}`;
    }
  }
  if (parsed.numTotalTests === 0 && broken === undefined) broken = 'no test ran';
  return { ran: parsed.numTotalTests, failed, broken };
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
  const selected = GUARANTEES.filter((entry) => only === undefined || only.test(entry.id));
  if (args.includes('--list')) {
    for (const entry of selected) {
      process.stdout.write(`${entry.id}\n  ${entry.rule}\n  ${entry.where}\n  ${entry.tests.join(', ')}\n`);
    }
    return;
  }
  if (selected.length === 0) throw new Error('no guarantee selected');

  const started = Date.now();
  const copy = realpathSync(mkdtempSync(join(tmpdir(), 'echo-context-guarantees-')));
  const rows = [];
  try {
    copyTree(copy);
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
      const path = join(copy, entry.file);
      const original = readFileSync(path, 'utf8');
      if (occurrences(original, entry.find) !== 1) {
        rows.push({ entry, verdict: 'ANCHOR LOST', detail: `\`find\` no longer occurs exactly once in ${entry.file}` });
        continue;
      }
      writeFileSync(path, original.replace(entry.find, () => entry.replace));
      const result = runTests(copy, testsOverride ?? entry.tests);
      writeFileSync(path, original);
      if (result.broken !== undefined) {
        rows.push({ entry, verdict: 'BROKEN', detail: result.broken });
      } else if (result.failed.length === 0) {
        rows.push({ entry, verdict: 'NOT CAUGHT', detail: `${result.ran} tests passed with the violation in place` });
      } else {
        rows.push({
          entry,
          verdict: 'caught',
          detail:
            result.failed[0] +
            (result.failed.length > 1 ? ` (+${result.failed.length - 1} more)` : ''),
        });
      }
      const row = rows.at(-1);
      process.stdout.write(`${row.verdict.padEnd(11)} ${entry.id}\n`);
      if (args.includes('--verbose')) {
        for (const name of result.failed) process.stdout.write(`            ${name}\n`);
      }
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }

  process.stdout.write('\n| Guarantee | Violation in | Result | Failing test or reason |\n|---|---|---|---|\n');
  for (const { entry, verdict, detail } of rows) {
    process.stdout.write(`| ${entry.rule} | ${entry.file} | ${verdict} | ${detail} |\n`);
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
