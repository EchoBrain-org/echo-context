import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// @ts-expect-error the committed beta release operator is intentionally plain .mjs.
import * as betaGate from '../../tools/beta-release-gate.mjs';

const {
  releaseNotes,
  buildPublishIntent,
  buildStageCommandPlan,
  previousReleaseVersion,
  compareVersions,
  flattenGithubPages,
  normalizeReleaseView,
  parseVersion,
  parseWorkflowRunId,
  selectIndependentApproval,
  selectVerifyCheck,
  validateEnvironmentPolicy,
  validateManifest,
  validateCanonicalRemote,
  validateHostedGateEvidence,
  validateHostedGateRunRecord,
  validateReleaseAssetRoster,
  validateReleaseRecord,
} = betaGate;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const SOURCE_SHA = '1'.repeat(40);
const SOURCE_TREE = '2'.repeat(40);
const ARTIFACT_SHA = '3'.repeat(64);
const RUNTIME_MANIFEST_SHA = '4'.repeat(64);
const RECEIPT_SHA = '5'.repeat(64);
const INSTALLED_TREE_SHA = '6'.repeat(64);

function manifestFixture() {
  return {
    schema: 'release-manifest.v2',
    repository: 'EchoBrain-org/echo-context',
    channel: 'beta',
    version: '0.1.0-beta.7',
    tag: 'v0.1.0-beta.7',
    source: {
      commit: SOURCE_SHA,
      tree: SOURCE_TREE,
    },
    artifact: {
      filename: 'echo-context-0.1.0-beta.7.tgz',
      sha256: ARTIFACT_SHA,
      bytes: 123_456,
      runtime_manifest_digest: RUNTIME_MANIFEST_SHA,
    },
    evidence: {
      local_checks: {
        commands: ['verify:search', 'ci', 'verify:operator', 'verify:guarantees'],
        previous_version: '0.1.0-beta.6',
        source_commit: SOURCE_SHA,
      },
      github_verify: {
        name: 'verify',
        app_id: 15_368,
        head_sha: SOURCE_SHA,
        conclusion: 'success',
        completed_at: '2026-08-03T20:00:00Z',
        url: 'https://github.com/EchoBrain-org/echo-context/actions/runs/1',
      },
      independent_review: {
        pull_request: 7,
        author: 'builder',
        reviewer: 'reviewer',
        commit_id: SOURCE_SHA,
        submitted_at: '2026-08-03T19:00:00Z',
        url: 'https://github.com/EchoBrain-org/echo-context/pull/7#review-1',
      },
    },
    promotion: {
      smoke: 'passed',
      receipt_sha256: RECEIPT_SHA,
      installed_tree_digest: INSTALLED_TREE_SHA,
    },
    release_policy: {
      draft_required: true,
      prerelease_required: true,
      immutable_required_before_publish: true,
    },
    toolchain: {
      node: '22.22.1',
      npm: '10.9.4',
    },
    runtime_authority: false,
    state_authority: false,
  };
}

function reviewFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    state: 'APPROVED',
    commit_id: SOURCE_SHA,
    submitted_at: '2026-08-03T19:00:00Z',
    user: {
      login: 'reviewer',
      type: 'User',
    },
    ...overrides,
  };
}

function checkFixture(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'verify',
    app: { id: 15_368 },
    head_sha: SOURCE_SHA,
    status: 'completed',
    conclusion: 'success',
    completed_at: '2026-08-03T20:00:00Z',
    ...overrides,
  };
}

describe('beta release identity', () => {
  it('pins both Git directions to the canonical GitHub host and repository', () => {
    const canonical = 'https://github.com/EchoBrain-org/echo-context.git';
    const checkoutCanonical = 'https://github.com/EchoBrain-org/echo-context';
    expect(validateCanonicalRemote(canonical, canonical)).toBe(canonical);
    expect(validateCanonicalRemote(checkoutCanonical, checkoutCanonical)).toBe(canonical);
    expect(validateCanonicalRemote(canonical, checkoutCanonical)).toBe(canonical);
    expect(() => validateCanonicalRemote('git@github.com:other/repo.git', canonical)).toThrow(
      /origin fetch and push URLs/u,
    );
    expect(() =>
      validateCanonicalRemote(canonical, 'https://example.com/echo-context.git'),
    ).toThrow(/origin fetch and push URLs/u);
  });

  it('accepts a beta or a final version, and nothing looser', () => {
    expect(parseVersion('0.1.0-beta.7')).toMatchObject({
      version: '0.1.0-beta.7',
      tag: 'v0.1.0-beta.7',
      channel: 'beta',
    });
    expect(parseVersion('v0.1.0')).toMatchObject({
      version: '0.1.0',
      tag: 'v0.1.0',
      channel: 'stable',
    });

    for (const invalid of [
      '0.1',
      '0.1.0-beta',
      '0.1.0-beta.07',
      '0.1.0-rc.1',
      '00.1.0-beta.7',
      '00.1.0',
      'v0.1.0-BETA.7',
      'v0.1.0-beta.7-extra',
      'v0.1.0+build',
      ' v0.1.0-beta.7',
      undefined,
    ]) {
      expect(() => parseVersion(invalid), invalid).toThrow(/invalid release version/u);
    }
  });

  it('orders releases by core, then beta number, with the final release after its betas', () => {
    const ascending = ['0.1.0-beta.7', '0.1.0-beta.12', '0.1.0', '0.1.1-beta.0', '0.2.0-beta.1', '1.0.0'];
    for (const [i, left] of ascending.entries()) {
      for (const [j, right] of ascending.entries()) {
        expect(compareVersions(left, `v${right}`), `${left} ${right}`).toBe(Math.sign(i - j));
      }
    }
  });

  it('upgrades from an installed release older than the candidate', () => {
    const prefix = mkdtempSync(join(tmpdir(), 'echo-previous-release-'));
    try {
      expect(() => previousReleaseVersion(prefix, '0.1.0')).toThrow(/no installed release/u);
      const packageRoot = join(prefix, 'lib', 'node_modules', 'echo-context');
      mkdirSync(packageRoot, { recursive: true });
      writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ version: '0.1.0-beta.13' }));
      expect(previousReleaseVersion(prefix, '0.1.0')).toBe('0.1.0-beta.13');
      for (const candidate of ['0.1.0-beta.13', '0.1.0-beta.12']) {
        expect(() => previousReleaseVersion(prefix, candidate)).toThrow(/must be older/u);
      }
      expect(() => previousReleaseVersion('relative/prefix', '0.1.0')).toThrow(/absolute path/u);
    } finally {
      rmSync(prefix, { recursive: true, force: true });
    }
  });
});

describe('review and hosted verification evidence', () => {
  it('combines every paginated review or check page and rejects response-shape drift', () => {
    expect(flattenGithubPages([[{ id: 1 }], [{ id: 2 }]])).toEqual([{ id: 1 }, { id: 2 }]);
    expect(
      flattenGithubPages([{ check_runs: [{ id: 1 }] }, { check_runs: [{ id: 2 }] }], 'check_runs'),
    ).toEqual([{ id: 1 }, { id: 2 }]);
    expect(() => flattenGithubPages([{ reviews: [] }])).toThrow(/lacks an array page/u);
    expect(() => flattenGithubPages([{}], 'check_runs')).toThrow(/lacks check_runs/u);
  });

  it('accepts an independent approval bound to the exact source commit', () => {
    const exact = reviewFixture();
    expect(selectIndependentApproval([exact], 'builder', SOURCE_SHA)).toBe(exact);
  });

  it('rejects stale, superseded, dismissed, self, and bot approvals', () => {
    const stale = reviewFixture({ commit_id: '9'.repeat(40) });
    const self = reviewFixture({ user: { login: 'builder', type: 'User' } });
    const bot = reviewFixture({ user: { login: 'review-bot', type: 'Bot' } });
    const exact = reviewFixture({
      id: 10,
      submitted_at: '2026-08-03T19:00:00Z',
    });

    for (const reviews of [
      [stale],
      [self],
      [bot],
      [
        exact,
        reviewFixture({
          id: 11,
          state: 'CHANGES_REQUESTED',
          submitted_at: '2026-08-03T19:01:00Z',
        }),
      ],
      [
        exact,
        reviewFixture({
          id: 12,
          state: 'DISMISSED',
          submitted_at: '2026-08-03T19:02:00Z',
        }),
      ],
    ]) {
      expect(() => selectIndependentApproval(reviews, 'builder', SOURCE_SHA)).toThrow(
        /no current independent GitHub approval/u,
      );
    }
  });

  it('requires the exact completed successful verify check from GitHub Actions', () => {
    const exact = checkFixture();
    expect(selectVerifyCheck([exact], SOURCE_SHA)).toBe(exact);

    for (const invalid of [
      checkFixture({ name: 'other' }),
      checkFixture({ app: { id: 99 } }),
      checkFixture({ head_sha: '9'.repeat(40) }),
      checkFixture({ status: 'in_progress' }),
      checkFixture({ conclusion: 'failure' }),
    ]) {
      expect(() => selectVerifyCheck([invalid], SOURCE_SHA)).toThrow(
        /lacks a successful verify check/u,
      );
    }

    expect(() =>
      selectVerifyCheck(
        [
          exact,
          checkFixture({
            id: 2,
            conclusion: 'failure',
            completed_at: '2026-08-03T20:01:00Z',
          }),
        ],
        SOURCE_SHA,
      ),
    ).toThrow(/lacks a successful verify check/u);
  });

  it('requires nested self-review protection, one exact tag policy, and a named reviewer', () => {
    const environment = {
      name: 'beta-release',
      can_admins_bypass: false,
      deployment_branch_policy: { custom_branch_policies: true },
      protection_rules: [
        {
          type: 'required_reviewers',
          prevent_self_review: true,
          reviewers: [{ type: 'User', reviewer: { login: 'independent-reviewer' } }],
        },
      ],
    };
    const policies = {
      branch_policies: [{ name: 'v*', type: 'tag' }],
    };
    expect(validateEnvironmentPolicy(environment, policies).reviewerLogins).toEqual([
      'independent-reviewer',
    ]);

    for (const [invalidEnvironment, invalidPolicies] of [
      [
        {
          ...environment,
          protection_rules: [{ ...environment.protection_rules[0], prevent_self_review: false }],
        },
        policies,
      ],
      [{ ...environment, can_admins_bypass: true }, policies],
      [environment, { branch_policies: [{ name: 'v*', type: 'branch' }] }],
      [environment, { branch_policies: [{ name: 'v*-beta.*', type: 'tag' }] }],
      [
        environment,
        {
          branch_policies: [
            { name: 'v*', type: 'tag' },
            { name: '*', type: 'tag' },
          ],
        },
      ],
    ]) {
      expect(() => validateEnvironmentPolicy(invalidEnvironment, invalidPolicies)).toThrow(
        /beta release gate:/u,
      );
    }
  });

  it('accepts only the exact hosted workflow path at the exact beta tag and source', () => {
    const manifest = manifestFixture();
    const binding = { gate_run_id: 42 };
    const run = {
      id: 42,
      event: 'workflow_dispatch',
      run_attempt: 1,
      path: `.github/workflows/beta-release-gate.yml@${manifest.tag}`,
      head_sha: SOURCE_SHA,
      status: 'completed',
      conclusion: 'success',
    };

    expect(validateHostedGateRunRecord(run, manifest, binding)).toBe(run);
    expect(
      validateHostedGateRunRecord(
        { ...run, path: '.github/workflows/beta-release-gate.yml' },
        manifest,
        binding,
      ),
    ).toMatchObject({ id: 42 });

    for (const invalid of [
      { ...run, id: 43 },
      { ...run, event: 'push' },
      { ...run, run_attempt: 2 },
      { ...run, path: '.github/workflows/beta-release-gate.yml@main' },
      { ...run, path: '.github/workflows/other.yml@v0.1.0-beta.7' },
      { ...run, head_sha: '9'.repeat(40) },
      { ...run, status: 'in_progress' },
      { ...run, conclusion: 'failure' },
    ]) {
      expect(() => validateHostedGateRunRecord(invalid, manifest, binding)).toThrow(
        /recorded hosted beta gate did not pass/u,
      );
    }
  });

  it('requires one successful hosted job and an independent configured environment approval', () => {
    const manifest = manifestFixture();
    const binding = { gate_run_id: 42 };
    const evidence = {
      runRecord: {
        id: 42,
        event: 'workflow_dispatch',
        run_attempt: 1,
        path: `.github/workflows/beta-release-gate.yml@${manifest.tag}`,
        head_sha: SOURCE_SHA,
        status: 'completed',
        conclusion: 'success',
        triggering_actor: { login: 'release-operator' },
      },
      jobs: {
        jobs: [
          {
            name: 'beta-release-gate',
            status: 'completed',
            conclusion: 'success',
            completed_at: '2026-08-03T20:10:00Z',
          },
        ],
      },
      approvals: [
        {
          state: 'approved',
          environments: [{ name: 'beta-release' }],
          user: { login: 'independent-reviewer' },
        },
      ],
    };
    const environmentPolicy = { reviewerLogins: ['independent-reviewer'] };

    expect(
      validateHostedGateEvidence(evidence, manifest, binding, environmentPolicy),
    ).toMatchObject({
      approval: { user: { login: 'independent-reviewer' } },
      job: { name: 'beta-release-gate' },
      run: { id: 42 },
    });

    expect(() =>
      validateHostedGateEvidence(
        {
          ...evidence,
          jobs: { jobs: [{ ...evidence.jobs.jobs[0], conclusion: 'failure' }] },
        },
        manifest,
        binding,
        environmentPolicy,
      ),
    ).toThrow(/lacks the beta-release-gate job/u);
    expect(() =>
      validateHostedGateEvidence(
        {
          ...evidence,
          approvals: [
            {
              ...evidence.approvals[0],
              user: { login: 'release-operator' },
            },
          ],
        },
        manifest,
        binding,
        { reviewerLogins: ['release-operator'] },
      ),
    ).toThrow(/lacks an independent beta-release approval/u);
    expect(() =>
      validateHostedGateEvidence(
        {
          ...evidence,
          runRecord: { ...evidence.runRecord, triggering_actor: undefined },
        },
        manifest,
        binding,
        environmentPolicy,
      ),
    ).toThrow(/lacks its triggering actor identity/u);
  });
});

describe('beta release manifest and assets', () => {
  it('accepts the exact safe manifest with package-promotion evidence', () => {
    const manifest = manifestFixture();
    expect(
      validateManifest(manifest, {
        tag: manifest.tag,
        version: manifest.version,
        sourceCommit: SOURCE_SHA,
        sourceTree: SOURCE_TREE,
      }),
    ).toBe(manifest);
  });

  it('rejects a manifest of another version, commit or tree', () => {
    for (const expected of [
      { version: '0.1.0-beta.8' },
      { sourceCommit: '9'.repeat(40) },
      { sourceTree: '9'.repeat(40) },
    ]) {
      expect(() => validateManifest(manifestFixture(), expected)).toThrow(/beta release gate:/u);
    }
  });

  it('rejects shape drift, incomplete promotion evidence, and runtime authority', () => {
    const extra = { ...manifestFixture(), unexpected: true };
    const missingPromotion = manifestFixture();
    // @ts-expect-error exercise rejection of a malformed external manifest.
    delete missingPromotion.promotion;
    const failedSmoke = manifestFixture();
    failedSmoke.promotion.smoke = 'failed';
    const badReceipt = manifestFixture();
    badReceipt.promotion.receipt_sha256 = 'not-a-digest';
    const runtimeAuthority = manifestFixture();
    runtimeAuthority.runtime_authority = true;
    const stateAuthority = manifestFixture();
    stateAuthority.state_authority = true;

    const skippedCheck = manifestFixture();
    skippedCheck.evidence.local_checks.commands.pop();
    const otherCommit = manifestFixture();
    otherCommit.evidence.local_checks.source_commit = '9'.repeat(40);
    const noUpgrade = manifestFixture();
    noUpgrade.evidence.local_checks.previous_version = noUpgrade.version;
    const wrongChannel = { ...manifestFixture(), channel: 'stable' };
    const selfReview = manifestFixture();
    selfReview.evidence.independent_review.reviewer = 'builder';
    const foreignCheck = manifestFixture();
    foreignCheck.evidence.github_verify.app_id = 99;

    for (const invalid of [
      null,
      extra,
      skippedCheck,
      otherCommit,
      noUpgrade,
      wrongChannel,
      selfReview,
      foreignCheck,
      missingPromotion,
      failedSmoke,
      badReceipt,
      runtimeAuthority,
      stateAuthority,
    ]) {
      expect(() => validateManifest(invalid)).toThrow(/beta release gate:/u);
    }
  });

  it('permits exactly the tarball, checksum, and safe manifest assets', () => {
    const manifest = manifestFixture();
    const assets = [
      { id: 1, state: 'uploaded', name: manifest.artifact.filename },
      {
        id: 2,
        state: 'uploaded',
        name: `${manifest.artifact.filename}.sha256`,
      },
      { id: 3, state: 'uploaded', name: 'release-manifest.v2.json' },
    ];
    expect(validateReleaseAssetRoster(assets, manifest)).toBe(assets);

    for (const invalid of [
      assets.slice(0, 2),
      [...assets, { id: 4, state: 'uploaded', name: 'promotion-result.json' }],
      [assets[0], assets[0], assets[2]],
    ]) {
      expect(() => validateReleaseAssetRoster(invalid, manifest)).toThrow(
        /release assets must be exactly/u,
      );
    }
  });

  it('normalizes the draft-capable gh release view into REST asset identities', () => {
    expect(
      normalizeReleaseView({
        assets: [
          {
            apiUrl: 'https://api.github.com/repos/EchoBrain-org/echo-context/releases/assets/123',
            digest: `sha256:${ARTIFACT_SHA}`,
            name: 'echo-context-0.1.0-beta.7.tgz',
            size: 123_456,
            state: 'uploaded',
          },
        ],
        body: 'reviewed beta notes',
        createdAt: '2026-08-03T21:00:00Z',
        databaseId: 99,
        isDraft: true,
        isImmutable: false,
        isPrerelease: true,
        name: 'ECHO Context 0.1.0-beta.7',
        tagName: 'v0.1.0-beta.7',
        targetCommitish: SOURCE_SHA,
        url: 'https://github.com/EchoBrain-org/echo-context/releases/tag/untagged-99',
      }),
    ).toMatchObject({
      id: 99,
      body: 'reviewed beta notes',
      draft: true,
      immutable: false,
      tag_name: 'v0.1.0-beta.7',
      assets: [{ id: 123, name: 'echo-context-0.1.0-beta.7.tgz' }],
    });
    expect(() =>
      normalizeReleaseView({
        databaseId: 99,
        assets: [{ name: 'missing-api-url' }],
      }),
    ).toThrow(/lacks a REST ID/u);
  });

  it('requires reviewed, version-specific technical-preview notes', () => {
    const notes = releaseNotes(manifestFixture());
    expect(notes).toContain('## ECHO Context 0.1.0-beta.7 — technical preview');
    expect(notes).toContain('keeps the beta.6 seven-tool read-only MCP contract');
    expect(notes).toContain('GitHub prerelease tarball, not an npm registry package');
    expect(notes).toContain(`Reviewed source: \`${SOURCE_SHA}\`.`);
    expect(() =>
      releaseNotes({
        ...manifestFixture(),
        version: '0.1.0-beta.8',
      }),
    ).toThrow(/reviewed release notes are missing/u);

    const beta9Notes = releaseNotes({
      ...manifestFixture(),
      version: '0.1.0-beta.9',
    });
    expect(beta9Notes).toContain('## ECHO Context 0.1.0-beta.9 — technical preview');
    expect(beta9Notes).toContain('conservative SQLite family indexes');

    const beta10Notes = releaseNotes({
      ...manifestFixture(),
      version: '0.1.0-beta.10',
    });
    expect(beta10Notes).toContain('## ECHO Context 0.1.0-beta.10 — technical preview');
    expect(beta10Notes).toContain('previous_source_database_digest');

    const beta11Notes = releaseNotes({ ...manifestFixture(), version: '0.1.0-beta.11' });
    expect(beta11Notes).toContain('## ECHO Context 0.1.0-beta.11 — technical preview');
    expect(beta11Notes).toContain('readable segments of one turn');
  });

  it('has committed notes for the current package version', () => {
    const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
    expect(readFileSync(join(ROOT, 'release-notes', `${version}.md`), 'utf8').trim()).not.toBe('');
  });

  it('treats the reviewed release body as immutable release identity', () => {
    const manifest = manifestFixture();
    const release = {
      assets: [
        { id: 1, state: 'uploaded', name: manifest.artifact.filename },
        { id: 2, state: 'uploaded', name: `${manifest.artifact.filename}.sha256` },
        { id: 3, state: 'uploaded', name: 'release-manifest.v2.json' },
      ],
      body: releaseNotes(manifest),
      draft: true,
      name: 'ECHO Context 0.1.0-beta.7',
      prerelease: true,
      tag_name: 'v0.1.0-beta.7',
    };
    expect(validateReleaseRecord(release, manifest, true)).toBe(release.assets);
    expect(() =>
      validateReleaseRecord({ ...release, body: `${release.body}\nchanged` }, manifest, true),
    ).toThrow(/release metadata differs/u);
  });

  it('makes a final version a full release, and a beta a prerelease', () => {
    const notes = mkdtempSync(join(tmpdir(), 'echo-release-notes-'));
    try {
      writeFileSync(join(notes, '999.0.0.md'), 'What changed.\n');
      const manifest = manifestFixture();
      manifest.version = '999.0.0';
      manifest.tag = 'v999.0.0';
      manifest.channel = 'stable';
      manifest.artifact.filename = 'echo-context-999.0.0.tgz';
      manifest.release_policy.prerelease_required = false;
      expect(validateManifest(manifest)).toBe(manifest);
      const release = {
        assets: [
          { id: 1, state: 'uploaded', name: manifest.artifact.filename },
          { id: 2, state: 'uploaded', name: `${manifest.artifact.filename}.sha256` },
          { id: 3, state: 'uploaded', name: 'release-manifest.v2.json' },
        ],
        body: releaseNotes(manifest, notes),
        draft: true,
        name: 'ECHO Context 999.0.0',
        prerelease: false,
        tag_name: 'v999.0.0',
      };
      expect(release.body).toMatch(/^## ECHO Context 999\.0\.0\n/u);
      expect(validateReleaseRecord(release, manifest, true, notes)).toBe(release.assets);
      expect(() => validateReleaseRecord({ ...release, prerelease: true }, manifest, true, notes)).toThrow(
        /release metadata differs/u,
      );
    } finally {
      rmSync(notes, { recursive: true, force: true });
    }
  });

  it('revalidates the final draft bytes before the irreversible publish edit', () => {
    const source = readFileSync(join(ROOT, 'tools', 'beta-release-gate.mjs'), 'utf8');
    const publishStart = source.indexOf('function publishBeta(');
    const draftStart = source.indexOf('if (release.draft) {', publishStart);
    const publishEnd = source.indexOf('const published = releaseForTag', draftStart);
    const block = source.slice(draftStart, publishEnd);
    const refetch = block.indexOf('const finalDraft = releaseForTag');
    const revalidate = block.indexOf('assertRemoteAssets(finalDraft');
    const intent = block.indexOf('assertPublishIntent(local, binding, true)');
    const edit = block.indexOf("gh(['release', 'edit'");
    expect([publishStart, draftStart, publishEnd, refetch, revalidate, intent, edit]).not.toContain(
      -1,
    );
    expect(refetch).toBeLessThan(revalidate);
    expect(revalidate).toBeLessThan(intent);
    expect(intent).toBeLessThan(edit);
  });

  it('binds a draft handoff to one exact returned workflow run', () => {
    expect(
      parseWorkflowRunId(
        'Created workflow dispatch\nhttps://github.com/EchoBrain-org/echo-context/actions/runs/123456\n',
      ),
    ).toBe(123_456);
    expect(() => parseWorkflowRunId('dispatch accepted without a URL')).toThrow(
      /did not return one run URL/u,
    );
    expect(() =>
      parseWorkflowRunId(
        'https://github.com/x/y/actions/runs/1\nhttps://github.com/x/y/actions/runs/2',
      ),
    ).toThrow(/did not return one run URL/u);
  });

  it('records a stable pre-publication authorization for crash-safe recovery', () => {
    expect(
      buildPublishIntent({
        artifactSha256: ARTIFACT_SHA,
        gateRunId: 123_456,
        manifestSha256: '7'.repeat(64),
        releaseId: 99,
        sourceCommit: SOURCE_SHA,
        tag: 'v0.1.0-beta.7',
      }),
    ).toEqual({
      artifact_sha256: ARTIFACT_SHA,
      gate_run_id: 123_456,
      manifest_sha256: '7'.repeat(64),
      release_id: 99,
      schema: 'beta-publish-intent.v1',
      source_commit: SOURCE_SHA,
      status: 'authorized',
      tag: 'v0.1.0-beta.7',
    });
  });
});

describe('local build-once stage plan', () => {
  it('runs every release check before it packs and smokes one artifact, each once', () => {
    const artifact = '/durable/beta 7/echo-context-0.1.0-beta.7.tgz';
    const prefix = '/durable/beta 7/prefix';
    const plan = buildStageCommandPlan({
      artifact,
      prefix,
      previous: '/durable/beta 6/prefix',
      database: '/live/context.db',
    });

    expect(plan.checks.map(({ argv }: { argv: string[] }) => argv)).toEqual([
      ['run', 'verify:search', '--', '/live/context.db'],
      ['run', 'ci'],
      ['run', 'verify:operator', '--', '--previous', '/durable/beta 6/prefix'],
      ['run', 'verify:guarantees'],
    ]);
    expect(plan.pack.argv).toEqual(['pack', '--pack-destination', '/durable/beta 7']);
    expect(plan.smoke.argv).toEqual([
      'run', '--silent', 'smoke:package', '--', artifact, '--prefix', prefix,
    ]);
  });

  it('names only scripts the package has', () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    for (const command of manifestFixture().evidence.local_checks.commands) {
      expect(Object.keys(scripts)).toContain(command);
    }
  });
});
