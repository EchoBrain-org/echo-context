export const PACKAGE_SMOKE_MARKER = 'session-to-mcp exact artifact marker';

const base = {
  sessionId: '019f5f43-20f0-7000-8000-000000000012',
  cwd: '/smoke',
  isSidechain: false,
  version: 'package-smoke',
};

/** A Claude Code session of one finished turn, one JSON line per entry. */
export const PACKAGE_SMOKE_SESSION = Object.freeze([
  {
    ...base,
    type: 'user',
    uuid: '019f5f43-20f0-7000-8000-000000000013',
    permissionMode: 'default',
    timestamp: '2026-07-20T00:00:01.000Z',
    message: { role: 'user', content: `capture ${PACKAGE_SMOKE_MARKER}` },
  },
  {
    ...base,
    type: 'assistant',
    uuid: '019f5f43-20f0-7000-8000-000000000014',
    timestamp: '2026-07-20T00:00:02.000Z',
    message: {
      role: 'assistant',
      model: 'package-smoke',
      content: [{ type: 'text', text: 'done' }],
      stop_reason: 'end_turn',
    },
  },
]);
