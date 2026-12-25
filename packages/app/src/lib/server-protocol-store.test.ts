import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { classifyProtocolDrift } from './server-protocol-store';

test.each([
  ['an older protocol', 'drift', PROTOCOL_VERSION - 1],
  ['a newer protocol', 'drift', PROTOCOL_VERSION + 1],
  ['the protocol this app was built with', 'match', PROTOCOL_VERSION],
  ['no protocol', 'unknown', null],
] as const)('a server that reports %s reads as %s', (_reported, drift, version) => {
  expect(classifyProtocolDrift(version)).toBe(drift);
});
