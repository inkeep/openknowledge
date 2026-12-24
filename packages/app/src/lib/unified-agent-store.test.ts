import { TERMINAL_CLI_IDS } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  IN_APP_THREAD_ID,
  loadStickyAgent,
  parseStickyCliId,
  parseStickyThreadAgent,
  saveStickyAgent,
  TERMINAL_CLI_ID,
  terminalCliId,
  threadAgentId,
  UNIFIED_AGENT_KEY,
} from './unified-agent-store';

const LEGACY_BOTTOM_KEY = 'ok-ask-ai-default-agent-v1';
const LEGACY_CREATE_KEY = 'ok-preferred-agent-v1';

function makeStorage(seed?: Record<string, string>) {
  const values = new Map<string, string>(Object.entries(seed ?? {}));
  return {
    map: values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

describe('unified-agent-store — load/save round-trip', () => {
  test('round-trips through the unified key', () => {
    const storage = makeStorage();
    saveStickyAgent('codex', storage);
    expect(storage.map.get(UNIFIED_AGENT_KEY)).toBe('codex');
    expect(loadStickyAgent(storage)).toBe('codex');
  });

  test('the unified key wins over both legacy keys when present', () => {
    const storage = makeStorage({
      [UNIFIED_AGENT_KEY]: 'cursor',
      [LEGACY_BOTTOM_KEY]: 'codex',
      [LEGACY_CREATE_KEY]: 'claude-code',
    });
    expect(loadStickyAgent(storage)).toBe('cursor');
  });
});

describe('unified-agent-store — migration shim (read-both legacy keys)', () => {
  test('migrates a bottom-composer CLI pick (the create key never carried one)', () => {
    const storage = makeStorage({ [LEGACY_BOTTOM_KEY]: terminalCliId('codex') });
    const migrated = loadStickyAgent(storage);
    expect(migrated).toBe('terminal-cli:codex');
    expect(parseStickyCliId(migrated)).toBe('codex');
  });

  test('migrates a create-composer app pick when no bottom pick exists', () => {
    const storage = makeStorage({ [LEGACY_CREATE_KEY]: 'cursor' });
    expect(loadStickyAgent(storage)).toBe('cursor');
  });

  test('prefers the bottom-composer key (CLI-capable) when both legacy keys are set', () => {
    const storage = makeStorage({
      [LEGACY_BOTTOM_KEY]: terminalCliId('claude'),
      [LEGACY_CREATE_KEY]: 'codex',
    });
    expect(parseStickyCliId(loadStickyAgent(storage))).toBe('claude');
  });

  test('a later save lands on the unified key and then wins (one-time migration)', () => {
    const storage = makeStorage({ [LEGACY_CREATE_KEY]: 'codex' });
    expect(loadStickyAgent(storage)).toBe('codex');
    saveStickyAgent('cursor', storage);
    expect(storage.map.get(UNIFIED_AGENT_KEY)).toBe('cursor');
    expect(loadStickyAgent(storage)).toBe('cursor');
  });

  test('returns null when nothing is stored anywhere', () => {
    expect(loadStickyAgent(makeStorage())).toBeNull();
  });

  test('a choice the browser has no room to store does not stop what the person asked for', () => {
    const full = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
    };
    expect(() => saveStickyAgent('codex', full)).not.toThrow();
  });
});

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

  test('a per-CLI sticky id round-trips through storage', () => {
    const storage = makeStorage();
    saveStickyAgent(terminalCliId('cursor'), storage);
    expect(loadStickyAgent(storage)).toBe('terminal-cli:cursor');
    expect(parseStickyCliId(loadStickyAgent(storage))).toBe('cursor');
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
