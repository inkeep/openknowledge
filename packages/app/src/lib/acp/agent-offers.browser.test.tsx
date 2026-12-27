import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  type AgentOffer,
  forgetAgentOffersForTests,
  getAgentOffer,
  rememberAgentOffer,
  useAgentOffer,
} from './agent-offers';

const STORAGE_KEY = 'ok-acp-agent-offers-v1';

const FAST_OPTION = {
  id: 'fast',
  name: 'Fast mode',
  category: 'model_config',
  type: 'boolean',
} as const;
const FAST_MODE: AgentOffer = { configOptions: [FAST_OPTION] };

const claudeChat: ThreadInfo = {
  threadId: 'chat-1',
  agent: { id: 'claude-acp', source: 'registry', name: 'Claude Agent' },
  title: 'Chat',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  configOptions: [{ ...FAST_OPTION, currentValue: false }],
};

const codexChat: ThreadInfo = {
  ...claudeChat,
  threadId: 'chat-2',
  agent: { id: 'codex-acp', source: 'registry', name: 'Codex' },
};

function savedOffers(): unknown {
  return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
}

function anotherWindowSaves(offers: Record<string, AgentOffer>): void {
  const saved = JSON.stringify(offers);
  localStorage.setItem(STORAGE_KEY, saved);
  anotherWindowSaved(saved);
}

function storageRefusesWrites() {
  const refusal = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('full', 'QuotaExceededError');
  });
  onTestFinished(() => refusal.mockRestore());
  return refusal;
}

function anotherWindowSaved(saved: string): void {
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, newValue: saved, storageArea: localStorage }),
    );
  });
}

beforeEach(() => {
  localStorage.removeItem(STORAGE_KEY);
  forgetAgentOffersForTests();
});
afterEach(() => {
  cleanup();
  localStorage.removeItem(STORAGE_KEY);
  forgetAgentOffersForTests();
});

test('an open composer shows the offer another window saves', () => {
  const { result } = renderHook(() => useAgentOffer('codex-acp'));
  expect(result.current).toBeNull();

  anotherWindowSaves({ 'codex-acp': FAST_MODE });

  expect(result.current).toEqual(FAST_MODE);
});

test("an offer another window's save dropped comes back beside that window's own", () => {
  const { result } = renderHook(() => useAgentOffer('claude-acp'));
  act(() => rememberAgentOffer(claudeChat));
  expect(result.current).toEqual(FAST_MODE);

  anotherWindowSaves({ 'codex-acp': FAST_MODE });

  expect(result.current).toEqual(FAST_MODE);
  forgetAgentOffersForTests();
  expect({ claude: getAgentOffer('claude-acp'), codex: getAgentOffer('codex-acp') }).toEqual({
    claude: FAST_MODE,
    codex: FAST_MODE,
  });
});

test("an offer another window's save dropped stays in this window while storage refuses to keep it", () => {
  const { result } = renderHook(() => useAgentOffer('claude-acp'));
  act(() => rememberAgentOffer(claudeChat));
  const dropping = JSON.stringify({ 'codex-acp': FAST_MODE });
  localStorage.setItem(STORAGE_KEY, dropping);
  const refusal = storageRefusesWrites();

  anotherWindowSaved(dropping);

  expect(refusal).toHaveBeenCalled();
  expect({ claude: result.current, codex: getAgentOffer('codex-acp') }).toEqual({
    claude: FAST_MODE,
    codex: FAST_MODE,
  });

  act(() => rememberAgentOffer(claudeChat));
  refusal.mockRestore();
  const newer: AgentOffer = { configOptions: [{ ...FAST_OPTION, name: 'Faster mode' }] };
  anotherWindowSaves({ 'claude-acp': newer });
  expect(result.current).toEqual(newer);
});

test('an offer storage refused is saved once the agent reports it again and there is room', () => {
  rememberAgentOffer(claudeChat);
  const dropping = JSON.stringify({ 'codex-acp': FAST_MODE });
  localStorage.setItem(STORAGE_KEY, dropping);
  const refusal = storageRefusesWrites();
  anotherWindowSaved(dropping);
  rememberAgentOffer(claudeChat);
  expect(savedOffers()).toEqual({ 'codex-acp': FAST_MODE });

  refusal.mockRestore();
  rememberAgentOffer(claudeChat);

  expect(savedOffers()).toEqual({ 'codex-acp': FAST_MODE, 'claude-acp': FAST_MODE });
});

test('a different offer another window saves stays as saved while an offer that save dropped comes back', () => {
  rememberAgentOffer(claudeChat);
  rememberAgentOffer(codexChat);
  const newer = { 'claude-acp': { configOptions: [{ ...FAST_OPTION, name: 'Faster mode' }] } };

  anotherWindowSaves(newer);

  expect(savedOffers()).toEqual({ ...newer, 'codex-acp': FAST_MODE });
});

test("an offer another window replaced is not put back once that window's newer one is dropped", () => {
  rememberAgentOffer(claudeChat);
  anotherWindowSaves({
    'claude-acp': { configOptions: [{ ...FAST_OPTION, name: 'Faster mode' }] },
  });

  anotherWindowSaves({ 'codex-acp': FAST_MODE });

  expect(savedOffers()).toEqual({ 'codex-acp': FAST_MODE });
});
