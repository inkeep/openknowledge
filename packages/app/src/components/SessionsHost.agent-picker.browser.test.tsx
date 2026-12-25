import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  connectThreads,
  framesOf,
  nextFrame,
  receive,
  resetThreadView,
} from '@/components/acp/thread-view-socket.test-helper';
import { SessionsHost } from '@/components/SessionsHost';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { resetStagedThreadDrafts } from '@/lib/acp/thread-draft-staging';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock('@/editor/DocumentContext', () => {
  const context = () => ({
    systemProvider: null,
    activePath: null,
    activeTarget: { kind: 'doc', target: 'notes/plan.md', documentPath: 'notes/plan.md' },
  });
  return { useDocumentContext: context, useOptionalDocumentContext: context };
});

const ATLAS = { source: 'custom', id: 'atlas', name: 'Atlas' } as const;
const BOREALIS = { source: 'custom', id: 'borealis', name: 'Borealis' } as const;

function chat(threadId: string, overrides: Partial<ThreadInfo> = {}): ThreadInfo {
  return {
    threadId,
    agent: ATLAS,
    title: 'First chat',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
    modes: null,
    configOptions: null,
    ...overrides,
  };
}

function AgentsPanel() {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <div ref={setContainer} className="flex h-[40rem] w-[40rem] flex-col" />
      <SessionsHost
        surface="agents-panel"
        bridge={null}
        visible
        agentsVisibilityRestoreSettled
        onVisibleChange={() => {}}
        installedClis={{}}
        container={container}
        isShowing={container !== null}
        onRequestEditorFocus={() => {}}
      />
    </>
  );
}

function messageTo(agentName: string) {
  return page.getByRole('textbox', { name: `Message ${agentName}` });
}

beforeEach(() => {
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  registerAgent(BOREALIS);
  registerAgent(ATLAS);
});

afterEach(() => {
  resetThreadView();
  resetStagedThreadDrafts();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

test.for([
  { chat: 'a chat with a draft', draft: 'Keep this draft' },
  { chat: 'an empty chat', draft: '' },
])(
  'a page taken out of $chat stays out when the chat moves to another agent',
  async ({ draft }) => {
    setPageListCache({
      pages: new Set(['notes/plan.md']),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      pageExtensions: new Map([['notes/plan.md', '.md']]),
    });
    onTestFinished(() => __resetPageListCacheForTests());
    connectThreads([chat('first')]);
    await receive({
      op: 'threads',
      threads: [chat('first')],
      attachmentCapabilities: { pathOnly: true, sendAcknowledgements: true, projectFiles: true },
    });
    const { unmount } = renderWithI18n(<AgentsPanel />);
    onTestFinished(unmount);
    await messageTo('Atlas').fill(draft);
    await page.getByRole('button', { name: "Don't send plan" }).click();
    await expect.element(page.getByTestId('agent-thread-open-file')).not.toBeInTheDocument();

    await page.getByRole('button', { name: /^Agent settings/ }).click();
    await page.getByTestId('agent-thread-agent-picker').click();
    await page.getByRole('menuitemradio', { name: 'Borealis' }).click();
    const moved = chat('moved', { agent: BOREALIS, createdAt: 2 });
    await receive({ op: 'created', reqId: await nextFrame('create', 1), info: moved });
    await messageTo('Borealis').click();
    await userEvent.keyboard(' now');
    await expect.element(messageTo('Borealis')).toHaveTextContent(`${draft} now`.trim());

    await page.getByTestId('agent-thread-send').click();
    await nextFrame('prompt', 1);
    expect(framesOf('prompt')[0]?.threadId).toBe('moved');
    expect(framesOf('prompt')[0]?.attachments ?? []).toEqual([]);
  },
);
