import { TERMINAL_CLI_IDS } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  IN_APP_THREAD_ID,
  parseStickyCliId,
  parseStickyThreadAgent,
  TERMINAL_CLI_ID,
  terminalCliId,
  threadAgentId,
} from './unified-agent-store';

describe('terminalCliId / parseStickyCliId', () => {
  test('round-trips each CLI through the per-CLI sentinel', () => {
    for (const cli of TERMINAL_CLI_IDS) {
      expect(parseStickyCliId(terminalCliId(cli))).toBe(cli);
    }
  });

  test('the per-CLI sentinel is `terminal-cli:<cli>`', () => {
    expect(terminalCliId('codex')).toBe('terminal-cli:codex');
    expect(terminalCliId('cursor')).toBe('terminal-cli:cursor');
  });

  test('the bare legacy `terminal-cli` sentinel migrates to claude', () => {
    expect(parseStickyCliId(TERMINAL_CLI_ID)).toBe('claude');
  });

  test('a non-CLI id (app target / junk / null) parses to null', () => {
    expect(parseStickyCliId('codex')).toBeNull();
    expect(parseStickyCliId('claude-code')).toBeNull();
    expect(parseStickyCliId('not-a-real-agent')).toBeNull();
    expect(parseStickyCliId(null)).toBeNull();
  });
});

describe('threadAgentId / parseStickyThreadAgent', () => {
  test('round-trips a concrete registered agent through the sentinel', () => {
    const id = threadAgentId({ source: 'registry', id: 'acme-agent' });
    expect(id).toBe('in-app-thread:registry:acme-agent');
    expect(parseStickyThreadAgent(id)).toEqual({
      kind: 'concrete',
      source: 'registry',
      id: 'acme-agent',
    });
  });

  test('the bare legacy sentinel parses as the default in-app agent', () => {
    expect(parseStickyThreadAgent(IN_APP_THREAD_ID)).toEqual({ kind: 'default' });
  });

  test('a custom-source agent id round-trips', () => {
    expect(parseStickyThreadAgent(threadAgentId({ source: 'custom', id: 'my-agent' }))).toEqual({
      kind: 'concrete',
      source: 'custom',
      id: 'my-agent',
    });
  });

  test('a non-thread id (CLI sentinel / app target / junk / null) parses to null', () => {
    expect(parseStickyThreadAgent(terminalCliId('codex'))).toBeNull();
    expect(parseStickyThreadAgent('claude-code')).toBeNull();
    expect(parseStickyThreadAgent('in-app-thread:bogus:x')).toBeNull();
    expect(parseStickyThreadAgent('in-app-thread:registry:')).toBeNull();
    expect(parseStickyThreadAgent(null)).toBeNull();
  });

  test('a concrete thread-agent sticky id is invisible to the CLI reader', () => {
    const id = threadAgentId({ source: 'registry', id: 'acme-agent' });
    expect(parseStickyCliId(id)).toBeNull();
  });
});
