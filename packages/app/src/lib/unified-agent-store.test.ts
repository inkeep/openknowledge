import { describe, expect, test } from 'vitest';
import {
  parseStickyCliId,
  parseStickyThreadAgent,
  terminalCliId,
  threadAgentId,
} from './unified-agent-store';

describe('the stored form of a pick', () => {
  test.each([
    ['terminal-cli:codex', 'codex'],
    ['terminal-cli', 'claude'],
    ['terminal-cli:not-a-cli', null],
    ['codex', null],
    ['in-app-thread:registry:codex', null],
    [null, null],
  ])('%s names the terminal tool %s', (stored, cli) => {
    expect(parseStickyCliId(stored)).toBe(cli);
  });

  test.each([
    ['in-app-thread:registry:acme', { kind: 'concrete', source: 'registry', id: 'acme' }],
    ['in-app-thread:custom:mine', { kind: 'concrete', source: 'custom', id: 'mine' }],
    ['in-app-thread', { kind: 'default' }],
    ['in-app-thread:bogus:acme', null],
    ['in-app-thread:registry:', null],
    ['terminal-cli:codex', null],
    [null, null],
  ])('%s names the in-app agent %j', (stored, agent) => {
    expect(parseStickyThreadAgent(stored)).toEqual(agent);
  });

  test('is what a new pick is written as', () => {
    expect(terminalCliId('codex')).toBe('terminal-cli:codex');
    expect(threadAgentId({ source: 'registry', id: 'acme' })).toBe('in-app-thread:registry:acme');
  });
});
