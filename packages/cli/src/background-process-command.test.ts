import { hostChildArg } from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import { followsEnvironmentProxy } from './background-process-command.ts';

test.each([
  [['host', '--host-kind', 'app'], false],
  [['host', 'folder-sync', hostChildArg(1)], false],
  [['start', hostChildArg(1), '--served-folder', '/notes'], false],
  [['host', 'mcp-proxy', '--resource', 'https://cloud.example/mcp'], true],
  [['start', '--port', '4000'], true],
  [['status'], true],
  [[], true],
])(
  "%j follows the environment's proxy unasked: %s, and always once Node's own variable asks",
  (argv, expected) => {
    expect(followsEnvironmentProxy(argv, {})).toBe(expected);
    expect(followsEnvironmentProxy(argv, { NODE_USE_ENV_PROXY: '1' })).toBe(true);
  },
);
