import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA = '1'.repeat(40);

/** Answers for `git`, `gh` and `npm` that let a release through every rule but
 * the checks. Each call is logged; `FAILS` names the npm script that fails. */
const STAND_IN = `
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const tool = basename(process.argv[1]);
const line = [tool, ...process.argv.slice(2)].join(' ');
appendFileSync(process.env.CALLS, line + '\\n');
const review = { id: 1, state: 'APPROVED', commit_id: '${SHA}', submitted_at: '2027-01-01T00:00:00Z', html_url: 'u', user: { login: 'reviewer', type: 'User' } };
const pull = { number: 1, merged_at: 'x', base: { ref: 'main' }, head: { sha: '${SHA}' }, user: { login: 'builder' } };
const check = { id: 1, name: 'verify', app: { id: 15368 }, head_sha: '${SHA}', status: 'completed', conclusion: 'success', completed_at: '2027-01-01T00:00:00Z', html_url: 'u' };
const answers = [
  [/^git remote get-url/, 'https://github.com/EchoBrain-org/echo-context.git'],
  [/^git rev-parse/, '${SHA}'],
  [/^git (status|fetch|merge-base|ls-remote)/, ''],
  [/^git show-ref/, '', 1],
  [/^gh repo view/, 'EchoBrain-org/echo-context'],
  [/^gh release view/, 'release not found', 1],
  [/^gh api .*\\/reviews/, JSON.stringify([[review]])],
  [/^gh api .*\\/check-runs/, JSON.stringify([{ check_runs: [check] }])],
  [/^gh api .*\\/pulls/, JSON.stringify([[pull]])],
  [/^npm --version/, '10.9.4'],
  [/^npm run /, '', process.argv[3] === process.env.FAILS ? 1 : 0],
  [/^npm pack/, ''],
];
const answer = answers.find(([pattern]) => pattern.test(line));
if (!answer) { console.error('no stand-in answer for: ' + line); process.exit(99); }
console.log(answer[1]);
process.exit(answer[2] ?? 0);
`;

describe.skipIf(process.platform === 'win32')('beta:stage', () => {
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'echo-release-stage-'));
    mkdirSync(join(scratch, 'bin'));
    for (const tool of ['git', 'gh', 'npm']) {
      const path = join(scratch, 'bin', tool);
      writeFileSync(path, `#!${process.execPath}\n${STAND_IN}`);
      chmodSync(path, 0o755);
    }
    const installed = join(scratch, 'previous', 'lib', 'node_modules', 'echo-context');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'package.json'), '{"version":"0.1.0-beta.1"}');
    writeFileSync(join(scratch, 'context.db'), '');
  });

  afterEach(() => rmSync(scratch, { recursive: true, force: true }));

  function stage(fails: string) {
    const calls = join(scratch, 'calls');
    const result = spawnSync(
      process.execPath,
      [
        join(ROOT, 'tools', 'beta-release-gate.mjs'),
        'stage',
        '--previous',
        join(scratch, 'previous'),
        '--database',
        join(scratch, 'context.db'),
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          CALLS: calls,
          FAILS: fails,
          HOME: scratch,
          PATH: `${join(scratch, 'bin')}${delimiter}${process.env['PATH']}`,
        },
      },
    );
    const releases = join(scratch, '.local', 'share', 'echo-context', 'releases');
    return {
      status: result.status,
      stderr: result.stderr,
      npm: readFileSync(calls, 'utf8').split('\n').filter((line) => /^npm (run|pack)/u.test(line)),
      roots: existsSync(releases) ? readdirSync(releases) : [],
    };
  }

  it.each(['verify:search', 'ci', 'verify:operator', 'verify:guarantees'])(
    'packs nothing when %s fails',
    (check) => {
      const staged = stage(check);
      expect(staged.status).toBe(1);
      expect(staged.stderr).toContain(`npm run ${check}`);
      expect(staged.npm.at(-1)).toContain(`npm run ${check}`);
      expect(staged.npm.filter((line) => line.startsWith('npm pack'))).toEqual([]);
      expect(staged.roots).toEqual([]);
    },
  );

  it('packs once every check has passed', () => {
    const staged = stage('none');
    // The stand-in packs no file, so the stage ends there.
    expect(staged.stderr).toContain('npm pack did not create');
    expect(staged.npm.map((line) => line.split(' ').slice(1, 3).join(' '))).toEqual([
      'run verify:search',
      'run ci',
      'run verify:operator',
      'run verify:guarantees',
      'pack --pack-destination',
    ]);
    expect(staged.roots).toHaveLength(1);
  });
});
