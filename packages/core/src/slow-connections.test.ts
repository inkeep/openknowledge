import net from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { allowSlowConnections } from './slow-connections.ts';

const nodesOwn = net.getDefaultAutoSelectFamilyAttemptTimeout();

afterEach(() => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(nodesOwn);
});

test('an address has time for a line with a round trip of 0.95 seconds', () => {
  allowSlowConnections();
  expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBeGreaterThan(950);
});

test('a longer time that somebody gave Node stays', () => {
  net.setDefaultAutoSelectFamilyAttemptTimeout(3_000);
  allowSlowConnections();
  expect(net.getDefaultAutoSelectFamilyAttemptTimeout()).toBe(3_000);
});
