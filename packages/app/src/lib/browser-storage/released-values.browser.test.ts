import { renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import {
  setShellSidebarSavedOpen,
  useShellSidebarSavedOpen,
} from '@/cloud-web/shell-sidebar-preference';
import { readBestScore, writeBestScore } from '@/components/blob-run/ok-blob-runner-logic';
import {
  __resetPropertiesCollapsedForTests,
  setPropertiesCollapsed,
  usePropertiesCollapsed,
} from '@/components/properties-collapsed-store';
import {
  readPendingEmailCode,
  rememberPendingEmailCode,
} from '@/components/welcome/pending-email-code';
import { persistAdvancedOpenState, readAdvancedOpenState } from '@/editor/components/PropPanel';
import { persistMode, readPersistedMode } from '@/editor/use-editor-mode';
import { getDefaultRegisteredAgent, registerAgent } from '@/lib/acp/registered-agents';
import { readDocPanelWidth, writeDocPanelWidth } from '@/lib/doc-panel-width-store';
import { applyToggleAtEveryWidth, readPins } from '@/lib/sidebar-pin-store';
import {
  moveChatHistory,
  swapEditorSidebars,
  useChatHistorySide,
  useFileSidebarSide,
} from '@/lib/sidebar-side-store';
import { loadStickyAgent, saveStickyAgent } from '@/lib/unified-agent-store';
import { applyLanguageToDom, readCachedLanguagePreference } from '@/lib/use-apply-config-language';
import { setInboxUnreadOnly, useInboxUnreadOnly } from '@/notifications/inbox-unread-preference';

const mine = { source: 'custom', id: 'mine', name: 'Mine' } as const;
const other = { source: 'custom', id: 'other', name: 'Other' } as const;
const code = { address: 'ada@example.com', sentAt: 1_760_000_000_000 };
const laterCode = { ...code, sentAt: 1_760_000_060_000 };

const shown =
  <Value>(useValue: () => Value) =>
  () =>
    renderHook(useValue).result.current;

const STORES = [
  {
    name: 'ok-shell-sidebar-open-v1',
    saved: 'false',
    read: shown(useShellSidebarSavedOpen),
    value: false,
    change: () => setShellSidebarSavedOpen(true),
    savedNext: 'true',
  },
  {
    name: 'ok-properties-collapsed-v1',
    saved: 'false',
    read: shown(() => usePropertiesCollapsed()[0]),
    value: false,
    change: () => setPropertiesCollapsed(true),
    savedNext: 'true',
  },
  {
    name: 'ok-inbox-unread-only-v1',
    saved: 'true',
    read: shown(useInboxUnreadOnly),
    value: true,
    change: () => setInboxUnreadOnly(false),
    savedNext: 'false',
  },
  {
    name: 'ok-editor-mode-v1',
    saved: 'source',
    read: () => readPersistedMode(),
    value: 'source',
    change: () => persistMode('wysiwyg'),
    savedNext: 'wysiwyg',
  },
  {
    name: 'ok-doc-panel-width-v1',
    saved: '420',
    read: () => readDocPanelWidth(),
    value: 420,
    change: () => writeDocPanelWidth(480.4),
    savedNext: '480',
  },
  {
    name: 'ok-sidebar-pins-v2',
    saved: '{"left":{"above":"collapsed"}}',
    read: () => readPins(),
    value: { left: { above: 'collapsed' } },
    change: () => applyToggleAtEveryWidth('left', 'open'),
    savedNext: '{"left":{"above":"open","below":"open","embedded":"open"}}',
  },
  {
    name: 'ok-file-sidebar-side-v1',
    saved: 'end',
    read: shown(useFileSidebarSide),
    value: 'end',
    change: () => swapEditorSidebars(),
    savedNext: 'start',
  },
  {
    name: 'ok-chat-history-side-v1',
    saved: 'start',
    read: shown(useChatHistorySide),
    value: 'start',
    change: () => moveChatHistory('right'),
    savedNext: 'end',
  },
  {
    name: 'ok-ask-ai-agent-v2',
    saved: 'terminal-cli:codex',
    read: () => loadStickyAgent(),
    value: 'terminal-cli:codex',
    change: () => saveStickyAgent('codex'),
    savedNext: 'codex',
  },
  {
    name: 'ok-acp-registered-agents-v1',
    saved: JSON.stringify({ agents: [mine], defaultKey: 'custom:mine' }),
    read: () => getDefaultRegisteredAgent(),
    value: mine,
    change: () => registerAgent(other, { makeDefault: false }),
    savedNext: JSON.stringify({ agents: [mine, other], defaultKey: 'custom:mine' }),
  },
  {
    name: 'ok-language-v1',
    saved: '{"pref":"fr","locale":"fr","dir":"ltr"}',
    read: () => readCachedLanguagePreference(),
    value: 'fr',
    change: () => applyLanguageToDom({ preference: 'system', locale: 'es' }),
    savedNext: '{"pref":"system","locale":"es","dir":"ltr"}',
  },
  {
    name: 'ok-blob-runner-best',
    saved: '421',
    read: () => readBestScore(),
    value: 421,
    change: () => writeBestScore(500.9),
    savedNext: '500',
  },
  {
    name: 'ok.propPanel.advanced.img',
    saved: 'true',
    read: () => readAdvancedOpenState('img'),
    value: true,
    change: () => persistAdvancedOpenState('img', false),
    savedNext: 'false',
  },
  {
    name: 'ok-pending-email-code-v1',
    area: 'sessionStorage',
    saved: JSON.stringify(code),
    read: () => readPendingEmailCode(),
    value: code,
    change: () => rememberPendingEmailCode(laterCode),
    savedNext: JSON.stringify(laterCode),
  },
] as const;

function refuse(): never {
  throw new DOMException('blocked', 'SecurityError');
}

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  __resetPropertiesCollapsedForTests();
});

test.each(STORES)('$name reads what a released app saved, and saves in the same form', (store) => {
  const storage = 'area' in store ? sessionStorage : localStorage;
  storage.setItem(store.name, store.saved);

  expect(store.read()).toEqual(store.value);

  store.change();
  expect(storage.getItem(store.name)).toBe(store.savedNext);
});

test.each(STORES)('$name breaks nothing in a browser that blocks site data', (store) => {
  vi.spyOn(window, 'localStorage', 'get').mockImplementation(refuse);
  vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(refuse);

  expect(() => {
    store.read();
    store.change();
  }).not.toThrow();
});

test.each(STORES)('$name breaks nothing in a browser that refuses to save', (store) => {
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(refuse);
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(refuse);
  const refusedSave = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(refuse);

  expect(() => {
    store.change();
    store.read();
  }).not.toThrow();
  expect(refusedSave).toHaveBeenCalled();
});

test('an agent v0 stored is still the one asked last, until another is chosen', () => {
  localStorage.setItem('ok-preferred-agent-v1', 'cursor');
  expect(loadStickyAgent()).toBe('cursor');
  localStorage.setItem('ok-ask-ai-default-agent-v1', 'terminal-cli:claude');
  expect(loadStickyAgent()).toBe('terminal-cli:claude');

  saveStickyAgent('codex');
  expect(loadStickyAgent()).toBe('codex');
});
