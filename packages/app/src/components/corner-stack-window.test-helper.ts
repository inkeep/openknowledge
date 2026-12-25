import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { onTestFinished } from 'vitest';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import type { DesktopBridgeStandInAnswers } from '@/lib/desktop-bridge-stand-in.test-helper';
import { FEEDBACK_CARD_DELAY_MS, PROACTIVE_CARDS_STORAGE_NAME } from '@/lib/proactive-cards-store';
import {
  dismissNotice,
  getNoticesSnapshot,
  installUpdateNoticesBridge,
} from '@/lib/update-notices-store';
import { openBrainWindow } from './brain-window.test-helper';

const CORNER_CHAT_TITLE = 'Corner chat';

export const CORNER_CHAT_THREAD = {
  threadId: 'corner-chat-thread',
  agent: { id: 'codex-acp', source: 'registry', name: 'Codex' },
  title: CORNER_CHAT_TITLE,
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  modes: null,
  configOptions: null,
} satisfies ThreadInfo;

interface CornerWindowOptions {
  readonly answers?: DesktopBridgeStandInAnswers;
  readonly feedback?: boolean;
  readonly terminal?: boolean;
  readonly thread?: ThreadInfo;
}

export async function openCornerWindow(options: CornerWindowOptions = {}) {
  if (options.feedback)
    localStorage.setItem(
      PROACTIVE_CARDS_STORAGE_NAME,
      JSON.stringify({ doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS } }),
    );
  onTestFinished(() => {
    localStorage.removeItem(PROACTIVE_CARDS_STORAGE_NAME);
    for (const notice of getNoticesSnapshot()) dismissNotice(notice.id);
  });
  return openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: options.feedback
      ? Array.from({ length: 10 }, (_, index) => `note-${index}.md`)
      : ['note.md'],
    threads: options.thread === undefined ? undefined : [options.thread],
    terminal: options.terminal ? terminalPaneAnswers() : undefined,
    answers: options.answers,
    beforeStart: () => installUpdateNoticesBridge(),
  });
}
