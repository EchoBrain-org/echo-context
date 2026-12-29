import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ECHO_CONTEXT_VERSION } from '../../src/version.js';
import { fakeLaunchd } from './fake-launchd.js';

// Factories for `vi.mock`, which has to be called in the test file itself:
//
//   vi.mock('node:child_process', async (original) =>
//     (await import('../fixtures/launchd-mocks.js')).childProcess(original));
//   vi.mock('node:os', async (original) =>
//     (await import('../fixtures/launchd-mocks.js')).os(original));
//   vi.mock('../../src/runtime/promotion-receipt.js', async () =>
//     (await import('../fixtures/launchd-mocks.js')).promotionReceipt());

/** Every launchctl, lsof, plutil and sleep the commands run goes to the fake. */
export async function childProcess(
  importOriginal: () => Promise<unknown>,
): Promise<typeof import('node:child_process')> {
  return {
    ...((await importOriginal()) as typeof import('node:child_process')),
    spawnSync: fakeLaunchd.spawnSync,
  } as typeof import('node:child_process');
}

/** The home directory, and so the LaunchAgents folder, is the scratch one. */
export async function os(
  importOriginal: () => Promise<unknown>,
): Promise<typeof import('node:os')> {
  return {
    ...((await importOriginal()) as typeof import('node:os')),
    homedir: () => fakeLaunchd.home,
  };
}

/** The package and its promotion receipt are verified by their own tests;
 * here every artifact the commands are given is the reviewed one. */
export function promotionReceipt(): unknown {
  return {
    verifyPromotionReceipt: (input: {
      expectedArtifactDigest: string;
      expectedPromotionReceiptDigest: string;
    }) => ({
      receipt: {
        version: ECHO_CONTEXT_VERSION,
        artifactDigest: input.expectedArtifactDigest,
        nodeExecutable: realpathSync(process.execPath),
        sourceCommit: 'c'.repeat(40),
        packageRoot: fakeLaunchd.home,
      },
      receiptPath: join(fakeLaunchd.home, 'promotion-receipt.json'),
      receiptDigest: input.expectedPromotionReceiptDigest,
      installedTree: { digest: 'd'.repeat(64) },
    }),
  };
}
