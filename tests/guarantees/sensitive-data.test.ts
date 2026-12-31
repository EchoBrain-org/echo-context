import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '../fixtures/jsonl.js';
import { captureOutput } from '../fixtures/output.js';
import {
  createScratchHome,
  startScratchRuntime,
  type ScratchHome,
  type ScratchRuntime,
} from '../fixtures/scratch-runtime.js';
import { seedClaudeSession, seedCodexSession } from '../fixtures/sessions.js';

// The owner's rule: protect credentials, payment card numbers, SSNs and
// similar; email addresses and phone numbers alone are acceptable.
//
// Synthetic values, assembled here so that no scanner reads this file as a
// leak. None is a real secret.
const SENSITIVE = {
  apiKey: ['sk', 'ant', 'api03', 'Zx9'.repeat(12)].join('-'),
  awsSecret: ['wJalrXUtnFEMI', 'K7MDENG', 'bPxRfiCYEXAMPLEKEY'].join('/'),
  cardNumber: ['4111', '1111', '1111', '1111'].join(' '),
  ssn: ['078', '05', '1120'].join('-'),
};
const ACCEPTABLE = {
  email: 'ada.lovelace@example.com',
  phone: '+1 415 555 0134',
};
const REMOTE_TOKEN = ['ghp', '_', 'A1b2'.repeat(9)].join('');
const REMOTE_WITH_TOKEN = `https://deploy-bot:${REMOTE_TOKEN}@github.com/acme/app.git`;

describe('sensitive text in captured sessions', () => {
  let scratch: ScratchHome;
  let daemon: ScratchRuntime;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(async () => {
    scratch = createScratchHome();
    output = captureOutput();
    const turns = (provider: string) => [
      {
        user: `${provider} deploy with key ${SENSITIVE.apiKey}, mail ${ACCEPTABLE.email}`,
        assistant: `${provider} charged card ${SENSITIVE.cardNumber}, call ${ACCEPTABLE.phone}`,
        tool: {
          name: 'Bash',
          args: { command: `export AWS_SECRET_ACCESS_KEY=${SENSITIVE.awsSecret}` },
          output: `${provider} applicant ssn ${SENSITIVE.ssn}`,
        },
      },
      { user: `${provider} follow-up`, assistant: `${provider} done` },
    ];
    seedCodexSession(scratch.codexSessionsDir, {
      id: '019f5f43-20f0-7000-8000-0000000000d1',
      repositoryUrl: REMOTE_WITH_TOKEN,
      turns: turns('codex'),
    });
    seedClaudeSession(scratch.claudeProjectsDir, {
      id: '019f5f43-20f0-7000-8000-0000000000d2',
      turns: turns('claude'),
    });
    daemon = await startScratchRuntime(scratch);
    await waitFor(async () => (await daemon.search('codex follow-up')).length > 0);
    await waitFor(async () => (await daemon.search('claude follow-up')).length > 0);
  });

  afterEach(async () => {
    await daemon.stop();
    output.restore();
    scratch.remove();
  });

  /** What a consumer reads back for a query: the matching turns in full. */
  async function retrieved(query: string): Promise<string> {
    const ids = (await daemon.search(query)).map((match) => match.id);
    if (ids.length === 0) return '';
    return (await daemon.callTool('get_atoms', { atom_ids: ids })).text;
  }

  /** Everything the database holds, read beside the running daemon. */
  function storedRows(): string {
    const db = new Database(scratch.dbPath, { readonly: true });
    try {
      return JSON.stringify(db.prepare('SELECT content, metadata FROM events').all());
    } finally {
      db.close();
    }
  }

  it('keeps email addresses and phone numbers', async () => {
    for (const provider of ['codex', 'claude']) {
      expect(await retrieved(`${provider} deploy with key`)).toContain(ACCEPTABLE.email);
      expect(await retrieved(`${provider} charged card`)).toContain(ACCEPTABLE.phone);
    }
  });

  it('never writes sensitive text to the logs or the record of recent calls', async () => {
    await retrieved(SENSITIVE.apiKey);
    await retrieved(SENSITIVE.cardNumber);
    const recentCalls = await (await fetch(`${daemon.baseUrl}/mcp/recent-calls`)).text();

    for (const value of [...Object.values(SENSITIVE), REMOTE_TOKEN]) {
      expect(output.text()).not.toContain(value);
      expect(recentCalls).not.toContain(value);
    }
  });

  // KNOWN GAPS, NOT GUARANTEES. The two tests below record what the daemon
  // does today, which does not meet the owner's rule. When capture starts
  // protecting such text they fail: replace each with the opposite assertion.
  it('CURRENT BEHAVIOUR: returns a credential or card number in a prompt or reply verbatim', async () => {
    for (const provider of ['codex', 'claude']) {
      const turn = await retrieved(`${provider} deploy with key`);
      expect(turn).toContain(SENSITIVE.apiKey);
      expect(turn).toContain(SENSITIVE.cardNumber);
    }
  });

  it('CURRENT BEHAVIOUR: stores a credential or SSN in a tool argument or tool output verbatim', async () => {
    const rows = storedRows();
    expect(rows.split(SENSITIVE.awsSecret).length - 1).toBe(2);
    expect(rows.split(SENSITIVE.ssn).length - 1).toBe(2);
  });

  it('stores and returns the git remote of a Codex session without the token embedded in it', async () => {
    expect(await retrieved('codex follow-up')).toContain('https://github.com/acme/app.git');
    expect(storedRows()).not.toContain(REMOTE_TOKEN);
  });
});

describe('a Codex checkpoint written before the git remote was scrubbed', () => {
  let scratch: ScratchHome;
  let daemon: ScratchRuntime | undefined;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(() => {
    scratch = createScratchHome();
    output = captureOutput();
  });

  afterEach(async () => {
    await daemon?.stop();
    output.restore();
    scratch.remove();
  });

  it('does not put the token on the turns stored after the upgrade', async () => {
    const session = {
      id: '019f5f43-20f0-7000-8000-0000000000d3',
      repositoryUrl: REMOTE_WITH_TOKEN,
    };
    seedCodexSession(scratch.codexSessionsDir, {
      ...session,
      turns: [{ user: 'question before the upgrade' }],
    });
    daemon = await startScratchRuntime(scratch);
    const checkpointed = (): boolean => {
      const db = new Database(scratch.dbPath, { readonly: true });
      try {
        return db.prepare('SELECT state FROM capture_checkpoints').all().length > 0;
      } finally {
        db.close();
      }
    };
    await waitFor(async () => checkpointed());
    await daemon.stop();
    daemon = undefined;

    const db = new Database(scratch.dbPath);
    const rewritten = db
      .prepare('UPDATE capture_checkpoints SET state = replace(state, ?, ?)')
      .run('https://github.com/acme/app.git', REMOTE_WITH_TOKEN);
    db.close();
    expect(rewritten.changes).toBe(1);

    seedCodexSession(scratch.codexSessionsDir, {
      ...session,
      turns: [{ user: 'question before the upgrade', assistant: 'answer after the upgrade' }],
    });
    daemon = await startScratchRuntime(scratch);
    const started = daemon;
    await waitFor(async () => (await started.search('answer after the upgrade')).length > 0);

    const rows = new Database(scratch.dbPath, { readonly: true });
    const stored = JSON.stringify(rows.prepare('SELECT metadata FROM events').all());
    rows.close();
    expect(stored).toContain('https://github.com/acme/app.git');
    expect(stored).not.toContain(REMOTE_TOKEN);
  });
});
